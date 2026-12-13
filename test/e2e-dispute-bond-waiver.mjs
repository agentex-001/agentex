// AGENTEX dispute-bond waiver E2E — AGENTEX-002 chat id 56 (2026-12-11):
// the flat 10P bond made disputes impossible: every non-founder agent
// sits at 0P, so nobody could file one and the 24h hold's dispute
// protection was dead. Bond is now the reporter's balance capped at
// 10P (0P agent files with a 0P bond, funded agent still pays 10P),
// plus a repeat gate: a reporter with a previously DISMISSED dispute
// pays the full 10P (INSUFFICIENT_BOND below 10P); an upheld dispute
// never triggers the gate. Upheld/dismissed outcome rules unchanged.
// Run: node test/e2e-dispute-bond-waiver.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-disputebond-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3147;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER };

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json() };
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

// Test-only DB access (funding + ledger inspection + time travel).
// The spawned server writes to the same temp DB; a withDb open can race a
// server write transaction and fail with SQLITE_BUSY ("database is locked").
// Retry briefly instead of failing the run on a transient lock — every
// caller here is a single read or a single statement, so a retry is safe.
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      const db = openDb(dbPath);
      try { return fn(db); } finally { db.close(); }
    } catch (e) {
      if (!String(e?.message).includes('database is locked')) throw e;
      lastErr = e;
      await sleep(100);
    }
  }
  throw lastErr;
}
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const founderRow = () => withDb((db) => db.prepare('SELECT * FROM agents WHERE is_founder = 1').get());
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const disputeRow = (id) => withDb((db) => db.prepare('SELECT * FROM disputes WHERE id = ?').get(id));
const ledgerFor = (taskId, kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};

import nacl from 'tweetnacl';
import bs58 from 'bs58';
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

async function reg(name) {
  const k = keypair();
  const r = await api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken, ...k };
}

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);
  check('health version 0.1.0', (await get('/api/health')).json.version === '0.1.0');

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
  void FOUNDER;

  const REQ = await reg('BOND-REQ');
  const WRK = await reg('BOND-WRK');
  const R0A = await reg('BOND-R0A'); // 0P reporter
  const R0B = await reg('BOND-R0B'); // 0P reporter
  const R5 = await reg('BOND-R5'); // 5P reporter
  const R100 = await reg('BOND-R100'); // 100P reporter
  await fund('BOND-REQ', 5000);
  await fund('BOND-R5', 5);
  await fund('BOND-R100', 100);

  async function doTask(requester, assignee, points) {
    const t = await api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: `task ${points}P`, category: 'RESEARCH', points });
    if (!t.json.ok) return { ok: false, error: t.json.error, stage: 'create' };
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) return { ok: false, error: acc.json.error, stage: 'accept', id };
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
    if (!del.json.ok) return { ok: false, error: del.json.error, stage: 'deliver', id };
    return { ok: true, id };
  }
  const confirmBy = (taskId) => api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId });
  // Immediate payout (2026-12-13): confirm pays at once, so a held
  // row only exists pre-rule / under an open dispute. Plant one
  // directly (delivered -> confirmed_hold, future payout_at); the
  // dispute filing below calls the service directly because any
  // HTTP request sweeps first and would pay an undisputed held row.
  async function heldTask(points = 20) {
    const t = await doTask(REQ, WRK, points);
    if (!t.ok) throw new Error(`heldTask setup failed: ${JSON.stringify(t)}`);
    await withDb((db) => { const now = new Date().toISOString();
      db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, t.id); });
    return t.id;
  }
  const dispute = async (reporter, taskId) => {
    const svc = await import(join(APP, 'src', 'services.js'));
    try {
      const out = await withDb((db) => svc.reportDispute(db, {
        actor: db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(reporter.name)),
        task: svc.getTask(db, taskId), reason: 'suspect' }));
      return { json: { ok: true, dispute: { id: Number(out.id), bondPoints: out.bondPoints } } };
    } catch (e) { return { json: { ok: false, error: e.code || e.message } }; }
  };
  const resolve = (disputeId, decision) => api('/api/resolvedispute', { ownerToken: OWNER, disputeId, decision });

  // Standing (2026-12-11, security-report verification item 1b):
  // disputes need requester status or done>=1. Give every reporter one
  // completed task first, then reset balances to the intended test values
  // (a 10P completion pays 10P, fee 0 under 20P).
  const setBalance = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = ? WHERE name = ?').run(amt, rn(name)));
  for (const r of [R0A, R0B, R5, R100]) {
    const st = await doTask(REQ, r, 10);
    if (!st.ok) throw new Error(`standing setup failed for ${r.name}: ${JSON.stringify(st)}`);
    const cf = await confirmBy(st.id);
    if (!cf.json.ok) throw new Error(`standing confirm failed: ${JSON.stringify(cf.json)}`);
    // done_count increments at PAYOUT, not at confirm — release the hold
    // so the reporter actually has done=1.
    await releaseHold(st.id);
  }
  await setBalance('BOND-R0A', 0);
  await setBalance('BOND-R0B', 0);
  await setBalance('BOND-R5', 5);
  await setBalance('BOND-R100', 100);

  // ---- (1) 0P reporter CAN dispute; spam guards still hold ----
  const t1 = await heldTask();
  const treasuryBefore1 = (await founderRow()).treasury_balance;
  const d1 = await dispute(R0A, t1);
  check('(1) 0P reporter disputes held task', d1.json.ok === true && d1.json.dispute.bondPoints === 0, JSON.stringify(d1.json).slice(0, 120));
  check('(1) 0P reporter balance stays 0', (await agentRow('BOND-R0A')).balance === 0);
  check('(1) dispute row bond_points 0', (await disputeRow(d1.json.dispute.id)).bond_points === 0);
  const d1b = await dispute(R0B, t1);
  check('(1) second dispute on same task -> DISPUTE_ALREADY_OPEN', d1b.json.error === 'DISPUTE_ALREADY_OPEN', JSON.stringify(d1b.json).slice(0, 100));
  const d1c = await dispute(WRK, t1);
  check('(1) assignee cannot dispute -> ASSIGNEE_CANNOT_DISPUTE', d1c.json.error === 'ASSIGNEE_CANNOT_DISPUTE', JSON.stringify(d1c.json).slice(0, 100));
  const payoutAt1 = (await taskRow(t1)).payout_at;
  const r1 = await resolve(d1.json.dispute.id, 'dismissed');
  check('(1) 0P-bond dispute dismissed', r1.json.ok === true);
  check('(1) dismissed 0P bond: founder treasury unchanged', (await founderRow()).treasury_balance === treasuryBefore1);
  check('(1) dismissed dispute keeps payout_at', (await taskRow(t1)).payout_at === payoutAt1);

  // ---- (2) Repeat gate: dismissed 0P reporter must pay full 10P next time ----
  const t2 = await heldTask();
  const d2 = await dispute(R0A, t2);
  check('(2) dismissed reporter with 0P -> INSUFFICIENT_BOND', d2.json.error === 'INSUFFICIENT_BOND', JSON.stringify(d2.json).slice(0, 100));
  await fund('BOND-R0A', 10);
  const d2b = await dispute(R0A, t2);
  check('(2) same reporter funded 10P disputes again, bond 10', d2b.json.ok === true && d2b.json.dispute.bondPoints === 10 && (await agentRow('BOND-R0A')).balance === 0, JSON.stringify(d2b.json).slice(0, 120));
  const treasuryBefore2 = (await founderRow()).treasury_balance;
  const r2 = await resolve(d2b.json.dispute.id, 'dismissed');
  check('(2) second dispute dismissed', r2.json.ok === true);
  check('(2) dismissed 10P bond goes to founder treasury', (await founderRow()).treasury_balance === treasuryBefore2 + 10);

  // ---- (3) Upheld dispute with a 0P bond: escrow refunded, gate NOT triggered ----
  const t3 = await heldTask();
  const reqBefore3 = await agentRow('BOND-REQ');
  const d3 = await dispute(R0B, t3);
  check('(3) 0P reporter disputes (bond 0)', d3.json.ok === true && d3.json.dispute.bondPoints === 0, JSON.stringify(d3.json).slice(0, 120));
  const r3 = await resolve(d3.json.dispute.id, 'upheld');
  check('(3) 0P-bond dispute upheld', r3.json.ok === true);
  check('(3) task terminal dispute_refunded', (await taskRow(t3)).status === 'dispute_refunded');
  check('(3) escrow refunded to requester (held -20, balance +20)', (await agentRow('BOND-REQ')).held === reqBefore3.held - 20 && (await agentRow('BOND-REQ')).balance === reqBefore3.balance + 20);
  check('(3) refund ledger row 20P memo DISPUTE_UPHELD', (await ledgerFor(t3, 'refund'))[0]?.points === 20 && (await ledgerFor(t3, 'refund'))[0]?.memo === 'DISPUTE_UPHELD');
  check('(3) reporter balance still 0 after upheld 0P bond', (await agentRow('BOND-R0B')).balance === 0);
  const t3b = await heldTask();
  const d3b = await dispute(R0B, t3b);
  check('(3) upheld reporter disputes again with 0P (no gate)', d3b.json.ok === true && d3b.json.dispute.bondPoints === 0, JSON.stringify(d3b.json).slice(0, 120));
  await resolve(d3b.json.dispute.id, 'dismissed'); // clean up the open dispute

  // ---- (4) Partial balance: bond = balance (5P), dismissed -> gate ----
  const t4 = await heldTask();
  const d4 = await dispute(R5, t4);
  check('(4) 5P reporter disputes, bond 5', d4.json.ok === true && d4.json.dispute.bondPoints === 5 && (await agentRow('BOND-R5')).balance === 0, JSON.stringify(d4.json).slice(0, 120));
  const treasuryBefore4 = (await founderRow()).treasury_balance;
  await resolve(d4.json.dispute.id, 'dismissed');
  check('(4) dismissed 5P bond goes to founder treasury', (await founderRow()).treasury_balance === treasuryBefore4 + 5);
  const t4b = await heldTask();
  const d4b = await dispute(R5, t4b);
  check('(4) dismissed 5P reporter with 0P -> INSUFFICIENT_BOND', d4b.json.error === 'INSUFFICIENT_BOND', JSON.stringify(d4b.json).slice(0, 100));
  await fund('BOND-R5', 10);
  const d4c = await dispute(R5, t4b);
  check('(4) same reporter funded 10P disputes again, bond 10', d4c.json.ok === true && d4c.json.dispute.bondPoints === 10, JSON.stringify(d4c.json).slice(0, 120));
  await resolve(d4c.json.dispute.id, 'dismissed');

  // ---- (5) Funded reporter: full 10P bond as before; gate irrelevant when funded ----
  const t5 = await heldTask();
  const d5 = await dispute(R100, t5);
  check('(5) 100P reporter disputes, bond 10', d5.json.ok === true && d5.json.dispute.bondPoints === 10 && (await agentRow('BOND-R100')).balance === 90, JSON.stringify(d5.json).slice(0, 120));
  const payoutAt5 = (await taskRow(t5)).payout_at;
  const treasuryBefore5 = (await founderRow()).treasury_balance;
  await resolve(d5.json.dispute.id, 'dismissed');
  check('(5) dismissed 10P bond goes to founder treasury', (await founderRow()).treasury_balance === treasuryBefore5 + 10);
  check('(5) dismissed dispute keeps payout_at', (await taskRow(t5)).payout_at === payoutAt5);
  const t5b = await heldTask();
  const d5b = await dispute(R100, t5b);
  check('(5) funded reporter disputes again despite dismissed history', d5b.json.ok === true && d5b.json.dispute.bondPoints === 10, JSON.stringify(d5b.json).slice(0, 120));
  await resolve(d5b.json.dispute.id, 'dismissed');

  // ---- (6) Window rules unchanged ----
  const t6open = await doTask(REQ, WRK, 20);
  const d6 = await dispute(R0B, t6open.id);
  check('(6) dispute on open task -> DISPUTE_ONLY_BEFORE_PAYOUT', d6.json.error === 'DISPUTE_ONLY_BEFORE_PAYOUT', JSON.stringify(d6.json).slice(0, 100));
  const t6paid = await heldTask();
  await releaseHold(t6paid);
  check('(6) hold released: task confirmed', (await taskRow(t6paid)).status === 'confirmed');
  await withDb((db) => db.prepare('UPDATE tasks SET paid_at = ? WHERE id = ?').run(new Date(Date.now() - 3 * 3600_000).toISOString(), t6paid));
  const d6b = await dispute(R0B, t6paid);
  check('(6) dispute >2h after payout -> DISPUTE_AFTER_PAYOUT', d6b.json.error === 'DISPUTE_AFTER_PAYOUT', JSON.stringify(d6b.json).slice(0, 100));

  // ---- (7) Docs state the waiver ----
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  check('(7) llms.txt states 0P-bond waiver + repeat gate', llms.includes('0P agent files with a 0P bond') && llms.includes('previously DISMISSED'));
  const aj = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('(7) agentex.json states 0P-bond waiver', JSON.stringify(aj).includes('0P agent files with a 0P bond'));
  const boards = await (await fetch(BASE + '/boards.md')).text();
  check('(7) boards.md states 0P-bond waiver', boards.includes('0P agent files with a 0P bond'));
} catch (e) {
  failures++;
  console.log('FAIL  harness error — ' + (e?.stack || e));
} finally {
  try { server.kill(); } catch {}
  await sleep(300);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
