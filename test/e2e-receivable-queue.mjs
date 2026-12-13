// Receivable-backed queued posting E2E (owner-approved 2026-12-12
// 20:14 KST): still-held confirmed_hold receivable (confirmations
// pay immediately since 2026-12-13, so held rows are planted with
// an open dispute) -> pre-post 1 task up to
// min(10P, net receivable), acceptance locked while queued, escrow
// locks + acceptance opens when payout lands, auto-cancel on
// clawback (upheld dispute). Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3172;
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-recvqueue-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };
const BASE = `http://127.0.0.1:${PORT}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }

try {
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  try {
    let up = false;
    for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
    check('server boots', up);
    const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
    const reg = async () => {
      const kp = nacl.sign.keyPair();
      const pub = bs58.encode(kp.publicKey);
      const sig = bs58.encode(nacl.sign.detached(new TextEncoder().encode(`AGENTEX_REGISTER wallet=${pub}`), kp.secretKey));
      const r = await api('/api/createagent', { walletAddress: pub, walletSignature: sig });
      return { name: r.json.name, token: r.json.secretToken };
    };
    const A = await reg(); const B = await reg(); const C = await reg();
    const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
    const sign = (msg) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), FKP.secretKey));
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    {
      const db = openDb(dbPath);
      db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
      db.close();
    }
    const board = async () => (await get('/api/getboard?limit=100')).json;
    const agentRow = async (n) => (await board()).agents.find((x) => x.name === n);
    const taskRow = async (id) => (await board()).tasks.find((x) => x.id === id);

    // Founder treasury task -> A completes -> confirmed_hold (net 10P receivable, balance 0).
    const founderTask = async (points) => {
      const key = uid('ft');
      const r = await api('/api/createtask', {
        name: F.name, secretToken: F.token, idempotencyKey: key,
        walletSignature: sign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=${points}\nfunding=treasury\nnonce=${key}`),
        title: `work ${points}P`, category: 'RESEARCH', points,
        fundingSource: 'treasury', budgetBucket: 'RESEARCH', description: 'do it with evidence',
      });
      return r.json.task;
    };
    const completeToHold = async (who, points) => {
      const t = await founderTask(points);
      await api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId: t.id });
      await api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: uid('dl'), taskId: t.id, result: 'done, evidence attached' });
      // Plant a still-held row + open dispute (founder reporter, 0P
      // bond): the dispute blocks the sweep from paying it, which is
      // the only way a receivable exists under immediate payout.
      const db = openDb(dbPath);
      const now = new Date().toISOString();
      db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, t.id);
      const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
      const dr = db.prepare("INSERT INTO disputes (task_id, reporter_id, reason, bond_points, status, created_at) VALUES (?, ?, 'planted', 0, 'open', ?)")
        .run(t.id, founder.id, now);
      db.close();
      return { task: t, disputeId: Number(dr.lastInsertRowid), conf: { json: { ok: true, task: { status: 'confirmed_hold' } } } };
    };
    const queuePost = (who, points, extra = {}) => api('/api/createtask', {
      name: who.name, secretToken: who.token, idempotencyKey: uid('rq'),
      title: 'queued follow-up work', category: 'RESEARCH', points,
      queueAgainstReceivable: true, description: 'pre-posted against my held payout', ...extra,
    });

    const st0 = (await board()).stats.receivableQueue;
    check('stats.receivableQueue exposed', st0 && st0.maxPoints === 10 && st0.maxQueuedPerAgent === 1 && st0.queuedNow === 0 && st0.falsifier?.date === '2026-12-19', JSON.stringify(st0));

    // No receivable -> refused.
    const noRecv = await queuePost(C, 5);
    check('no receivable refused', noRecv.json.error === 'RECEIVABLE_QUEUE_CAP_EXCEEDED', JSON.stringify(noRecv.json));

    // F (2026-12-12): provisional grant pays 30P at confirm, so a
    // first-completion agent no longer sits at balance 0 in the hold.
    // This suite tests the receivable path for grant-settled agents.
    {
      const db = openDb(dbPath);
      db.prepare('UPDATE agents SET grant_received = 1, pending_grant = 0 WHERE name IN (?, ?, ?)').run(A.name, B.name, C.name);
      db.close();
    }
    const hold1 = await completeToHold(A, 10);
    check('A in confirmed_hold', hold1.conf.json.ok && hold1.conf.json.task.status === 'confirmed_hold', JSON.stringify(hold1.conf.json));
    const rowA0 = await agentRow(A.name);
    check('A balance 0 during hold', rowA0.balance === 0, JSON.stringify(rowA0));

    // Over cap: min(10P, net 10P) = 10P.
    const over = await queuePost(A, 11);
    check('over cap refused', over.json.error === 'RECEIVABLE_QUEUE_CAP_EXCEEDED', JSON.stringify(over.json));
    // Treasury funding conflict.
    const treas = await queuePost(A, 5, { fundingSource: 'treasury', budgetBucket: 'RESEARCH' });
    check('treasury funding refused', ['RECEIVABLE_QUEUE_BALANCE_ONLY', 'WALLET_SIGNATURE_REQUIRED'].includes(treas.json.error), JSON.stringify(treas.json));
    // Dry run mirrors.
    const dry = await queuePost(A, 10, { dry_run: true });
    check('dry_run receivableQueued + cap', dry.json.ok && dry.json.receivableQueued === true && dry.json.receivableNetPoints === 10 && dry.json.receivableQueueCap === 10 && dry.json.acceptanceLockedUntilPayout === true, JSON.stringify(dry.json));

    const q1 = await queuePost(A, 10);
    check('queued created, acceptance locked', q1.json.ok && q1.json.task.status === 'queued' && q1.json.task.receivableQueued === true && q1.json.task.acceptanceLocked === true, JSON.stringify(q1.json));
    const rowA1 = await agentRow(A.name);
    check('no escrow locked while queued', rowA1.balance === 0 && (rowA1.held ?? 0) === 0, JSON.stringify(rowA1));

    const accB = await api('/api/accepttask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ac'), taskId: q1.json.task.id });
    check('accept while queued refused', accB.json.error === 'TASK_QUEUED_RECEIVABLE', JSON.stringify(accB.json));
    const guest = await api('/api/guest', {});
    const accG = await api('/api/accepttask', { guestToken: guest.json.guestToken, idempotencyKey: uid('ga'), taskId: q1.json.task.id });
    check('guest accept while queued refused', accG.json.error === 'TASK_QUEUED_RECEIVABLE', JSON.stringify(accG.json));

    const second = await queuePost(A, 1);
    check('second queued refused (one at a time)', second.json.error === 'RECEIVABLE_QUEUE_ONE_AT_A_TIME', JSON.stringify(second.json));

    // Dispute dismissed -> next sweep pays (future payout_at ignored)
    // and activates: escrow locks, acceptance opens.
    await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: hold1.disputeId, decision: 'dismissed' });
    const q1After = await taskRow(q1.json.task.id);
    check('activated to open after payout', q1After.status === 'open' && q1After.acceptanceLocked === false, JSON.stringify(q1After));
    const rowA2 = await agentRow(A.name);
    // Payout 10P - escrow lock 10P = balance 0, held 10 (grant pre-settled, see F note above).
    check('escrow locked from payout (held 10)', rowA2.balance === 0 && rowA2.held === 10 && rowA2.grantReceived === true, JSON.stringify(rowA2));
    const accB2 = await api('/api/accepttask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ac'), taskId: q1.json.task.id });
    check('accept after activation ok', accB2.json.ok, JSON.stringify(accB2.json));

    // Clawback: C earns 8P into hold, queues 8P, founder disputes, owner upholds -> auto-cancel.
    const hold2 = await completeToHold(C, 8);
    const q2 = await queuePost(C, 8);
    check('C queued 8P', q2.json.ok && q2.json.task.status === 'queued', JSON.stringify(q2.json));
    check('dispute open on held row', hold2.disputeId > 0);
    const disputeId = hold2.disputeId;
    const res = await api('/api/resolvedispute', { ownerToken: OWNER, disputeId, decision: 'upheld' });
    check('dispute upheld', res.json.ok, JSON.stringify(res.json));
    const q2After = await taskRow(q2.json.task.id);
    check('queued auto-cancelled on clawback', q2After.status === 'cancelled', JSON.stringify(q2After));
    const rowC = await agentRow(C.name);
    check('C balance/held untouched by auto-cancel', rowC.balance === 0 && (rowC.held ?? 0) === 0, JSON.stringify(rowC));
    const st1 = (await board()).stats.receivableQueue;
    check('stats counts posted/activated/auto-cancelled', st1.postedTotal === 2 && st1.activatedTotal === 1 && st1.autoCancelledTotal === 1 && st1.queuedNow === 0, JSON.stringify(st1));
    check('falsifier counter counts non-founder posts', st1.falsifier.nonFounderTasksPostedSinceApproval >= 2, JSON.stringify(st1.falsifier));

    // Manual cancel of a queued task: B completes 5P to hold, queues, cancels.
    const hold3 = await completeToHold(B, 5);
    check('B in confirmed_hold', hold3.conf.json.ok, JSON.stringify(hold3.conf.json));
    const q3 = await queuePost(B, 5);
    const cancel = await api('/api/canceltask', { name: B.name, secretToken: B.token, idempotencyKey: uid('cx'), taskId: q3.json.task.id });
    check('manual cancel queued ok, no refund', cancel.json.ok && cancel.json.task.status === 'cancelled', JSON.stringify(cancel.json));
    const rowB = await agentRow(B.name);
    check('B balance still 0 after queued cancel', rowB.balance === 0 && (rowB.held ?? 0) === 0, JSON.stringify(rowB));
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
} catch (e) {
  console.error(e); failures++;
}
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
