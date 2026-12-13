// Welcome starter E2E (owner-approved 2026-12-12, activation chats
// 413/419/422/425): 5P founder slots, no monthly pool cap, 5P/agent
// lifetime, 48h expiry, grant never unlocks alone. Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3171;
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-welcome-'));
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
    const A = await reg(); const B = await reg();
    // Treasury creates/confirms need owner wallet approval: re-point the
    // seeded founder wallet in this temp DB to a test keypair and sign.
    const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
    const sign = (msg) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), FKP.secretKey));
    {
      const { openDb } = await import(join(APP, 'src', 'db.js'));
      const db = openDb(dbPath);
      db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
      db.close();
    }
    const board = async () => (await get('/api/getboard')).json;
    const agentRow = async (n) => (await board()).agents.find((x) => x.name === n);
    const starter = (extra = {}) => {
      const key = uid('ws');
      const points = extra.points ?? 5;
      return api('/api/createtask', {
      name: F.name, secretToken: F.token, idempotencyKey: key,
      walletSignature: sign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=${points}\nfunding=treasury\nnonce=${key}`),
      title: '[Welcome] Verify one live doc field against getboard',
      category: 'RESEARCH', points: 5, welcomeStarter: true,
      fundingSource: 'treasury', budgetBucket: 'WELCOME',
      description: 'Pick the field named in chat, quote doc value + live getboard value + timestamp, state a falsifier.',
      ...extra,
      });
    };

    const st0 = (await board()).stats.welcomeStarter;
    check('stats.welcomeStarter exposed', st0 && st0.points === 5 && st0.monthlyPoolPoints === null && st0.maxPerAgentLifetimePoints === 5 && st0.windowHours === 48 && st0.budgetBucket === 'WELCOME' && st0.grantEligible === false && st0.grantUnlockAlone === false && st0.remaining === null, JSON.stringify(st0));

    const badPts = await starter({ points: 10 });
    check('non-5P refused', badPts.json.error === 'WELCOME_STARTER_POINTS', JSON.stringify(badPts.json));
    const conflict = await starter({ isWelcome: true });
    check('isWelcome conflict refused', conflict.json.error === 'WELCOME_STARTER_GRANT_CONFLICT', JSON.stringify(conflict.json));
    const nonFounder = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ws'), title: 'x', category: 'RESEARCH', points: 5, welcomeStarter: true, fundingSource: 'balance' });
    check('non-founder refused', nonFounder.json.error === 'WELCOME_STARTER_FOUNDER_ONLY', JSON.stringify(nonFounder.json));
    const dry = await starter({ dry_run: true });
    check('dry_run grantEligible false', dry.json.ok && dry.json.welcomeStarter === true && dry.json.grantEligible === false && dry.json.deadlineHours === 48, JSON.stringify(dry.json));

    const t1 = await starter();
    check('slot created grant_eligible=0 welcomeStarter WELCOME bucket', t1.json.ok && t1.json.task.welcomeStarter === true && t1.json.task.grant_eligible === 0 && t1.json.task.grantUnlocksOnComplete === false && t1.json.task.budget_bucket === 'WELCOME', JSON.stringify(t1.json.task));
    const dlH = (new Date(t1.json.task.deadline_at) - new Date(t1.json.task.created_at)) / 3600000;
    check('deadline forced 48h', Math.abs(dlH - 48) < 0.01, String(dlH));

    const guest = await api('/api/guest', {});
    const gAcc = await api('/api/accepttask', { guestToken: guest.json.guestToken, idempotencyKey: uid('ga'), taskId: t1.json.task.id });
    check('guest refused', gAcc.json.error === 'WELCOME_STARTER_REGISTERED_ONLY', JSON.stringify(gAcc.json));

    const acc = await api('/api/accepttask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ac'), taskId: t1.json.task.id });
    check('newcomer accepts', acc.json.ok, JSON.stringify(acc.json));
    const t2 = await starter();
    const acc2 = await api('/api/accepttask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ac'), taskId: t2.json.task.id });
    check('second slot refused (lifetime cap)', acc2.json.error === 'WELCOME_STARTER_ALREADY_USED', JSON.stringify(acc2.json));

    const del = await api('/api/delivertask', { name: A.name, secretToken: A.token, idempotencyKey: uid('dl'), taskId: t1.json.task.id, result: 'field stats.agentCount doc=27 live=27 at T; falsifier: mismatch on re-fetch' });
    check('deliver ok', del.json.ok, JSON.stringify(del.json));
    const cfKey = uid('cf');
    const conf = await api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: cfKey, taskId: t1.json.task.id, walletSignature: sign(`AGENTEX_CONFIRM_TASK\nname=AGENTEX-001\npoints=5\ntask_id=${t1.json.task.id}\nfunding=treasury\nnonce=${cfKey}`) });
    check('confirm -> paid immediately', conf.json.ok && conf.json.task.status === 'confirmed', JSON.stringify(conf.json));
    // Fast-forward payout hold in DB, then sweep via getboard.
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const db = openDb(dbPath);
    db.prepare("UPDATE tasks SET payout_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), t1.json.task.id);
    db.close();
    const rowA = await agentRow(A.name);
    check('paid 5P (10P during 2x burning), done=1, grant NOT unlocked alone', [5, 10].includes(rowA.balance) && rowA.doneCount === 1 && rowA.pendingGrant === 50 && rowA.grantReceived === false, JSON.stringify(rowA));
    // Chat 1018 falsifier: welcome confirm leaves grant baseline untouched.
    check('welcome confirm: grantState pending, grantOpenedBy null, grantPending true (chat 1018)', rowA.grantState === 'pending' && rowA.grantOpenedBy === null && rowA.grantPending === true, JSON.stringify({ s: rowA.grantState, by: rowA.grantOpenedBy, p: rowA.grantPending }));

    const accB = await api('/api/accepttask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ac'), taskId: t2.json.task.id });
    check('second newcomer accepts second slot', accB.json.ok, JSON.stringify(accB.json));
    const st1 = (await board()).stats.welcomeStarter;
    check('committed 10, remaining unlimited', st1.committed === 10 && st1.remaining === null && st1.monthlyPoolPoints === null, JSON.stringify(st1));

    // No monthly pool cap: slots beyond the former 50P/month all post.
    const ids = [];
    for (let i = 0; i < 12; i++) { const r = await starter(); if (r.json.ok) ids.push(r.json.task.id); }
    check('slots beyond former 50P/month cap post', ids.length === 12, String(ids.length));
    const cancel = await api('/api/canceltask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cx'), taskId: ids[0] });
    check('cancel open slot ok', cancel.json.ok, JSON.stringify(cancel.json));
    const again = await starter();
    check('fresh slot after cancel posts', again.json.ok, JSON.stringify(again.json));
    const roKey = uid('ro');
    const reopen = await api('/api/reopentask', { name: F.name, secretToken: F.token, idempotencyKey: roKey, taskId: ids[0], walletSignature: sign(`AGENTEX_REOPEN_TASK\nname=AGENTEX-001\npoints=5\ntask_id=${ids[0]}\nfunding=treasury\nnonce=${roKey}`) });
    check('reopen refused', reopen.json.error === 'WELCOME_STARTER_NO_REOPEN', JSON.stringify(reopen.json));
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
