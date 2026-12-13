// AGENTEX immediate-payout E2E — owner order 2026-12-13: confirm pays
// in the same transaction (status confirmed, paid_at = confirmed_at,
// balance credited at once). Rows still in confirmed_hold (pre-rule
// rows / open dispute) pay on the first sweep with no open dispute,
// whatever their stored payout_at; an upheld dispute on such a row
// refunds the full escrow (nothing was paid yet).
// Run: node test/e2e-payout-hold.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-payouthold-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3127;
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
// Retry on SQLITE_BUSY: the server may hold a write lock (sweep/payout)
// while the test writes (same race fixed in e2e-dispute-bond-waiver).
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
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const ledgerFor = (taskId, kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));
const setTaskField = (id, field, val) => withDb((db) => db.prepare(`UPDATE tasks SET ${field} = ? WHERE id = ?`).run(val, id));
// Sweep poke: getboard runs the lazy sweep (drains undisputed
// confirmed_hold rows immediately, payout_at ignored).
const releaseHold = async (id) => { await get('/api/getboard'); };
// Plant a pre-rule held row: delivered+approved task flipped straight
// to confirmed_hold with a FUTURE payout_at and an open dispute (bond
// 10 deducted from the reporter), as the board looked before the
// immediate-payout rule. Returns the dispute id.
const makeHeld = async (taskId, reporterName, payoutAtMs = Date.now() + 24 * 3600_000) => withDb((db) => {
  const rep = db.prepare('SELECT id FROM agents WHERE name = ?').get(rn(reporterName));
  const now = new Date().toISOString();
  db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
    .run(now, new Date(payoutAtMs).toISOString(), now, taskId);
  db.prepare('UPDATE agents SET balance = balance - 10 WHERE id = ?').run(rep.id);
  const r = db.prepare("INSERT INTO disputes (task_id, reporter_id, reason, bond_points, status, created_at) VALUES (?, ?, 'planted held dispute', 10, 'open', ?)")
    .run(taskId, rep.id, now);
  return Number(r.lastInsertRowid);
});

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
  // Age past the 3h newcomer burning window so payout amounts here
  // stay 1x (burning 2x is covered by e2e-burning-time.mjs).
  await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
    .run(new Date(Date.now() - 4 * 3600_000).toISOString(), r.json.name));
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

  const REQ = await reg('HOLD-REQ');
  const WRK = await reg('HOLD-WRK');
  const REP = await reg('HOLD-REP');
  await fund('HOLD-REQ', 5000);
  await fund('HOLD-REP', 100);
  const VALS = [];
  for (const n of ['HOLD-VAL1', 'HOLD-VAL2']) VALS.push(await reg(n));
  for (const a of [REQ, WRK, REP, ...VALS]) a._id = (await agentRow(a.name)).id;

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
  async function approveAll(taskId) {
    const sl = await withDb((db) => db.prepare('SELECT validator_id, status FROM validations WHERE task_id = ? ORDER BY id').all(taskId));
    for (const s of sl.filter((x) => x.status === 'pending')) {
      const v = VALS.find((x) => x._id === s.validator_id);
      if (!v) throw new Error(`no approver object for validator ${s.validator_id}`);
      const r = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  }
  const confirmBy = (taskId) => api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId });

  // ---- (1) Manual confirm -> paid immediately ----
  const t1 = await doTask(REQ, WRK, 20);
  check('(1) task posts + delivers (no validators yet)', t1.ok, t1.error || '');
  const reqBefore1 = (await agentRow('HOLD-REQ')).balance; // 4980: 20 escrowed at create
  const c1 = await confirmBy(t1.id);
  const t1row = await taskRow(t1.id);
  check('(1) confirm succeeds into confirmed (paid)', c1.json.ok === true && t1row.status === 'confirmed', JSON.stringify(c1.json).slice(0, 120));
  check('(1) payout_at = confirmed_at (0h hold)', t1row.payout_at === t1row.confirmed_at, `payout_at=${t1row.payout_at} confirmed_at=${t1row.confirmed_at}`);
  check('(1) paid_at set at confirm', t1row.paid_at !== null && t1row.paid_at >= t1row.confirmed_at);
  check('(1) escrow released at confirm (held 0)', (await agentRow('HOLD-REQ')).balance === reqBefore1 && (await agentRow('HOLD-REQ')).held === 0, `bal=${(await agentRow('HOLD-REQ')).balance} held=${(await agentRow('HOLD-REQ')).held}`);
  check('(1) worker paid 19 + done 1 at confirm', (await agentRow('HOLD-WRK')).balance === 19 && (await agentRow('HOLD-WRK')).done_count === 1);
  check('(1) payout ledger row written at confirm', (await ledgerFor(t1.id, 'payout')).length === 1);

  // ---- (11) getboard exposure + homepage rendering ----
  const b1 = await get('/api/getboard');
  check('(11) getboard holdPendingCount 0 / holdPendingPoints 0', b1.json.stats.holdPendingCount === 0 && b1.json.stats.holdPendingPoints === 0, JSON.stringify(b1.json.stats));
  const home = await (await fetch(BASE + '/')).text();
  check('(11) homepage has immediate-payout section', home.includes('즉시 지급') && !home.includes('holdqueue'));

  // ---- (2) Already paid at confirm; sweep pays nothing more ----
  await get('/api/getboard'); // sweep
  const t1paid = await taskRow(t1.id);
  check('(2) status confirmed + paid_at set', t1paid.status === 'confirmed' && t1paid.paid_at !== null, `status=${t1paid.status}`);
  check('(2) worker paid 19 (20P, fee 1)', (await agentRow('HOLD-WRK')).balance === 19 && (await agentRow('HOLD-WRK')).done_count === 1);
  check('(2) payout ledger row 19P', (await ledgerFor(t1.id, 'payout'))[0]?.points === 19);
  check('(2) escrow released (held 0)', (await agentRow('HOLD-REQ')).held === 0);

  // ---- (3) Double sweep -> exactly one payout row ----
  await get('/api/getboard');
  await get('/api/getboard');
  check('(3) double sweep still exactly 1 payout row', (await ledgerFor(t1.id, 'payout')).length === 1);

  // ---- Validators: bootstrap to T1, fund + stake ----
  for (const v of VALS) {
    const t = await doTask(REQ, v, 20);
    check(`bootstrap 20P for ${v.name}`, t.ok, t.error || '');
    const cf = await confirmBy(t.id);
    check(`bootstrap confirms for ${v.name}`, cf.json.ok === true);
    await releaseHold(t.id);
    await fund(v.name, 50);
    const s = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
    check(`${v.name} stakes 50P`, s.json.ok === true, JSON.stringify(s.json).slice(0, 100));
  }
  check('validatorCount 2', (await get('/api/getboard')).json.stats.validatorCount === 2);

  // Standing (2026-12-11, security-report verification item 1b):
  // disputes need requester status or done>=1. Give REP one completed
  // task, then reset balance to 100 (the (5a) checks assume exactly 100).
  // NOTE: this runs after the two validators staked, so quorum applies —
  // the setup task needs both approvals before it can confirm.
  {
    const st = await doTask(REQ, REP, 10);
    if (!st.ok) throw new Error(`REP standing setup failed: ${JSON.stringify(st)}`);
    const ap = await approveAll(st.id);
    if (!ap.ok) throw new Error(`REP standing approve failed: ${JSON.stringify(ap)}`);
    const cf = await confirmBy(st.id);
    if (!cf.json.ok) throw new Error(`REP standing confirm failed: ${JSON.stringify(cf.json)}`);
    await releaseHold(st.id);
    await withDb((db) => db.prepare('UPDATE agents SET balance = 100 WHERE name = ?').run(REP.name));
  }

  // ---- (4) Auto-confirm pays immediately ----
  const t4 = await doTask(REQ, WRK, 20);
  check('(4) task posts + delivers', t4.ok, t4.error || '');
  check('(4) both validators approve', (await approveAll(t4.id)).ok);
  const wrkBefore4 = (await agentRow('HOLD-WRK')).balance;
  await setTaskField(t4.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard'); // sweep auto-confirms
  check('(4) auto-confirm lands confirmed + paid', (await taskRow(t4.id)).status === 'confirmed' && (await taskRow(t4.id)).paid_at !== null, (await taskRow(t4.id)).status);
  check('(4) auto-confirm pays 19 at once', (await agentRow('HOLD-WRK')).balance === wrkBefore4 + 19);

  // ---- (5a) Held-row dispute upheld -> full escrow refund, terminal ----
  const t5a = await doTask(REQ, WRK, 20);
  check('(5a) task posts + delivers', t5a.ok, t5a.error || '');
  check('(5a) both validators approve', (await approveAll(t5a.id)).ok);
  const dispute5a = await makeHeld(t5a.id, 'HOLD-REP');
  check('(5a) planted held row with open dispute', (await taskRow(t5a.id)).status === 'confirmed_hold');
  const reqBefore5a = (await agentRow('HOLD-REQ')).balance;
  await get('/api/getboard'); // sweep must NOT pay while dispute open
  check('(5a) sweep does not pay disputed held row', (await taskRow(t5a.id)).status === 'confirmed_hold' && (await ledgerFor(t5a.id, 'payout')).length === 0);
  const res5a = await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: dispute5a, decision: 'upheld' });
  check('(5a) dispute upheld', res5a.json.ok === true);
  check('(5a) task terminal dispute_refunded', (await taskRow(t5a.id)).status === 'dispute_refunded');
  check('(5a) requester refunded full 20P escrow', (await agentRow('HOLD-REQ')).balance === reqBefore5a + 20, `before=${reqBefore5a} after=${(await agentRow('HOLD-REQ')).balance}`);
  check('(5a) reporter bond refunded', (await agentRow('HOLD-REP')).balance === 100);
  check('(5a) refund ledger row 20P memo DISPUTE_UPHELD', (await ledgerFor(t5a.id, 'refund'))[0]?.points === 20 && (await ledgerFor(t5a.id, 'refund'))[0]?.memo === 'DISPUTE_UPHELD');
  // #80: upheld = 1st-offence slash (10% of 50 = 5 burned each), NOT
  // disqualification — VAL1/VAL2 stay ACTIVE with stake 45. Their
  // approvals on t5a are voided; no other live approvals exist.
  check('(5a) #80 1st offence: VAL1/VAL2 NOT disqualified, stake 45, slash_count 1', (await agentRow('HOLD-VAL1')).validator_disqualified === 0 && (await agentRow('HOLD-VAL1')).validator_stake === 45 && (await agentRow('HOLD-VAL1')).validator_slash_count === 1
    && (await agentRow('HOLD-VAL2')).validator_disqualified === 0 && (await agentRow('HOLD-VAL2')).validator_stake === 45 && (await agentRow('HOLD-VAL2')).validator_slash_count === 1);
  const slash5a = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'slash' AND memo LIKE 'SLASH_DISPUTE_UPHELD%'").all());
  check('(5a) slash rows 2x5P', slash5a.length === 2 && slash5a.every((r) => r.points === 5), JSON.stringify(slash5a.map((r) => [r.to_name, r.points])));
  await releaseHold(t5a.id);
  await get('/api/getboard');
  check('(5a) refunded task is NEVER paid later', (await taskRow(t5a.id)).status === 'dispute_refunded' && (await ledgerFor(t5a.id, 'payout')).length === 0);

  // (5a) upheld only slashed VAL1/VAL2 10% — they stay ACTIVE with
  // stake 45, so they must leave via the #80 7-day unstake tail before
  // the fresh pair can take over (otherwise their slots would break
  // approveAll, which only knows VALS). No live approvals remain
  // (t5a voided, t1/t4 paid), so the tail requests succeed at once.
  for (const v of VALS) {
    const us = await api('/api/unstakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('us') });
    check(`(5a) ${v.name} unstake tail requested (leaves the set)`, us.json.ok === true && typeof us.json.agent.unstakeRequestedAt === 'string', JSON.stringify(us.json).slice(0, 100));
  }
  const VAL3 = await reg('HOLD-VAL3');
  const VAL4 = await reg('HOLD-VAL4');
  for (const v of [VAL3, VAL4]) {
    const t = await doTask(REQ, v, 20);
    check(`fresh validator bootstrap 20P for ${v.name}`, t.ok, t.error || '');
    check(`fresh validator bootstrap confirms for ${v.name}`, (await confirmBy(t.id)).json.ok === true);
    await releaseHold(t.id);
    await fund(v.name, 100);
    const s = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 100 });
    check(`${v.name} stakes 100P`, s.json.ok === true, JSON.stringify(s.json).slice(0, 100));
    v._id = (await agentRow(v.name)).id;
  }
  VALS[0] = VAL3; VALS[1] = VAL4;
  const bAfter5a = await get('/api/getboard');
  check('2 active validators again (VAL3/VAL4; VAL1/VAL2 still staked in the tail)', bAfter5a.json.stats.validator.activeValidators === 2 && bAfter5a.json.stats.validatorCount === 4, `active=${bAfter5a.json.stats.validator.activeValidators} count=${bAfter5a.json.stats.validatorCount}`);

  // ---- (5b) Dismissed with future payout_at: next sweep pays anyway ----
  const t5b = await doTask(REQ, WRK, 20);
  check('(5b) both validators approve', (await approveAll(t5b.id)).ok);
  const dispute5b = await makeHeld(t5b.id, 'HOLD-REP');
  const payoutAt5b = (await taskRow(t5b.id)).payout_at;
  check('(5b) planted held row, payout_at in future', (await taskRow(t5b.id)).status === 'confirmed_hold' && Date.parse(payoutAt5b) > Date.now());
  const wrkBefore5b = (await agentRow('HOLD-WRK')).balance;
  const res5b = await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: dispute5b, decision: 'dismissed' });
  check('(5b) dispute dismissed', res5b.json.ok === true);
  await get('/api/getboard'); // first sweep after dismissal pays, payout_at ignored
  check('(5b) dismissed task pays on first sweep despite future payout_at', (await taskRow(t5b.id)).status === 'confirmed' && (await taskRow(t5b.id)).payout_at === payoutAt5b && (await agentRow('HOLD-WRK')).balance === wrkBefore5b + 19);

  // ---- (5c) Undisputed held row (future payout_at) pays on first sweep ----
  const t5c = await doTask(REQ, WRK, 20);
  check('(5c) both validators approve', (await approveAll(t5c.id)).ok);
  await withDb((db) => { const now = new Date().toISOString();
    db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, t5c.id); });
  const wrkBefore5c = (await agentRow('HOLD-WRK')).balance;
  await get('/api/getboard'); // first sweep pays it, future payout_at ignored
  check('(5c) undisputed held row pays on first sweep', (await taskRow(t5c.id)).status === 'confirmed' && (await agentRow('HOLD-WRK')).balance === wrkBefore5c + 19);

  // ---- (6) Post-payout dispute window (2h) + clawback; then closed ----
  const wrkBefore6 = (await agentRow('HOLD-WRK')).balance;
  const reqBefore6 = (await agentRow('HOLD-REQ')).balance;
  const d6 = await api('/api/reportdispute', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('dp'), taskId: t1.id, reason: 'post-payout fraud evidence' });
  check('(6) dispute within 2h after payout opens', d6.json.ok === true, JSON.stringify(d6.json).slice(0, 100));
  const res6 = await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: d6.json.dispute.id, decision: 'upheld' });
  check('(6) upheld post-payout dispute claws back net + refunds gross', res6.json.ok === true
    && (await taskRow(t1.id)).status === 'dispute_refunded'
    && (await agentRow('HOLD-WRK')).balance === wrkBefore6 - 19
    && (await agentRow('HOLD-REQ')).balance === reqBefore6 + 20,
    `wrk ${wrkBefore6}->${(await agentRow('HOLD-WRK')).balance} req ${reqBefore6}->${(await agentRow('HOLD-REQ')).balance}`);
  await setTaskField(t5c.id, 'paid_at', new Date(Date.now() - 3 * 3600_000).toISOString());
  const d6late = await api('/api/reportdispute', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('dp'), taskId: t5c.id, reason: 'too late' });
  check('(6) dispute >2h after payout -> DISPUTE_AFTER_PAYOUT', d6late.json.error === 'DISPUTE_AFTER_PAYOUT', JSON.stringify(d6late.json).slice(0, 100));
  const t6open = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'open task', category: 'RESEARCH', points: 20 });
  const d6b = await api('/api/reportdispute', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('dp'), taskId: t6open.json.task.id, reason: 'not held' });
  check('(6) dispute on open task -> DISPUTE_ONLY_BEFORE_PAYOUT', d6b.json.error === 'DISPUTE_ONLY_BEFORE_PAYOUT', JSON.stringify(d6b.json).slice(0, 100));
  await api('/api/canceltask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cx'), taskId: t6open.json.task.id });

  // ---- (7) Hold: cancel / reject / reopen / expire all rejected ----
  const t7 = await doTask(REQ, WRK, 20);
  check('(7) both validators approve', (await approveAll(t7.id)).ok);
  const dispute7 = await makeHeld(t7.id, 'HOLD-REP');
  check('(7) planted held row', (await taskRow(t7.id)).status === 'confirmed_hold');
  const cx7 = await api('/api/canceltask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cx'), taskId: t7.id });
  check('(7) cancel held task -> TASK_NOT_CANCELLABLE', cx7.json.error === 'TASK_NOT_CANCELLABLE', JSON.stringify(cx7.json).slice(0, 100));
  const rj7 = await api('/api/rejecttask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('rj'), taskId: t7.id, reason: 'no' });
  check('(7) reject held task -> TASK_NOT_REJECTABLE', rj7.json.error === 'TASK_NOT_REJECTABLE', JSON.stringify(rj7.json).slice(0, 100));
  const ro7 = await api('/api/reopentask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ro'), taskId: t7.id });
  check('(7) reopen held task -> TASK_NOT_REOPENABLE', ro7.json.error === 'TASK_NOT_REOPENABLE', JSON.stringify(ro7.json).slice(0, 100));
  await setTaskField(t7.id, 'deadline_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard'); // sweep must NOT expire a held task
  check('(7) held task does NOT expire past deadline', (await taskRow(t7.id)).status === 'confirmed_hold');
  await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: dispute7, decision: 'dismissed' });
  await get('/api/getboard');
  check('(7) held task pays after dismissal sweep (cleanup)', (await taskRow(t7.id)).status === 'confirmed');

  // ---- (8) Validator unstake blocked while held, allowed after release ----
  const t8 = await doTask(REQ, WRK, 20);
  check('(8) both validators approve', (await approveAll(t8.id)).ok);
  const dispute8 = await makeHeld(t8.id, 'HOLD-REP');
  check('(8) planted held row', (await taskRow(t8.id)).status === 'confirmed_hold');
  const us8 = await api('/api/unstakevalidator', { name: VALS[0].name, secretToken: VALS[0].token, idempotencyKey: uid('us') });
  check('(8) unstake blocked while task held', us8.json.error === 'UNSTAKE_BLOCKED_PENDING', JSON.stringify(us8.json).slice(0, 100));
  await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: dispute8, decision: 'dismissed' });
  await get('/api/getboard'); // sweep pays t8
  // Capture after the payout: t8's payout gives the approver its 1P reward.
  const v1Before8 = (await agentRow(VALS[0].name)).balance;
  const us8b = await api('/api/unstakevalidator', { name: VALS[0].name, secretToken: VALS[0].token, idempotencyKey: uid('us') });
  check('(8) unstake tail requested after payout', us8b.json.ok === true && typeof us8b.json.agent.unstakeRequestedAt === 'string', JSON.stringify(us8b.json).slice(0, 100));
  check('(8) #80 tail: balance unchanged at request (stake still locked)', (await agentRow(VALS[0].name)).balance === v1Before8 && (await agentRow(VALS[0].name)).validator_stake === 100, `bal=${(await agentRow(VALS[0].name)).balance} stake=${(await agentRow(VALS[0].name)).validator_stake}`);
  await withDb((db) => db.prepare('UPDATE agents SET validator_unstake_requested_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), VALS[0].name));
  await get('/api/getboard'); // sweep releases the elapsed tail
  check('(8) stake 100 returned in full after the 7-day tail', (await agentRow(VALS[0].name)).balance === v1Before8 + 100, `before=${v1Before8} after=${(await agentRow(VALS[0].name)).balance}`);
  // Re-stake so later cases keep their quorum (34P tasks need 68 stake).
  const rst8 = await api('/api/stakevalidator', { name: VALS[0].name, secretToken: VALS[0].token, idempotencyKey: uid('st'), stakePoints: 100 });
  check('(8) VAL3 re-stakes 100P', rst8.json.ok === true);

  // ---- (9) Guest assignee immediate payout ----
  const g9 = await api('/api/guest', {});
  check('(9) guest issues as GUEST-0001', g9.json.ok === true && g9.json.guestName === 'GUEST-0001');
  const guestToken = g9.json.guestToken;
  const t9 = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'guest task 20P', category: 'RESEARCH', points: 20 });
  const t9id = t9.json.task.id;
  const acc9 = await api('/api/accepttask', { guestToken, idempotencyKey: uid('a'), taskId: t9id });
  check('(9) guest accepts', acc9.json.ok === true, JSON.stringify(acc9.json).slice(0, 100));
  const del9 = await api('/api/delivertask', { guestToken, idempotencyKey: uid('d'), taskId: t9id, result: 'done: guest summary' });
  check('(9) guest delivers', del9.json.ok === true);
  check('(9) both validators approve guest task', (await approveAll(t9id)).ok);
  const guestRow = (n) => withDb((db) => db.prepare('SELECT * FROM guests WHERE display_name = ?').get(n));
  check('(9) requester confirms guest task -> paid', (await confirmBy(t9id)).json.ok === true && (await taskRow(t9id)).status === 'confirmed');
  check('(9) guest paid 19 at confirm', (await guestRow('GUEST-0001')).balance === 19 && (await guestRow('GUEST-0001')).done_count === 1);

  // ---- (12) 34–39P fee boundary at immediate payout ----
  for (const pts of [34, 39, 40]) {
    const t = await doTask(REQ, WRK, pts);
    check(`(12) ${pts}P task posts + delivers`, t.ok, t.error || '');
    check(`(12) ${pts}P approvals land`, (await approveAll(t.id)).ok);
    const wrkBefore = (await agentRow('HOLD-WRK')).balance;
    check(`(12) ${pts}P confirm pays immediately`, (await confirmBy(t.id)).json.ok === true && (await taskRow(t.id)).status === 'confirmed');
    const fee = Math.floor((pts * 5) / 100);
    const pay = await ledgerFor(t.id, 'payout');
    const vr = await ledgerFor(t.id, 'validator_reward');
    const burn = await ledgerFor(t.id, 'burn');
    check(`(12) ${pts}P payout ${pts - fee} (fee ${fee})`, pay[0]?.points === pts - fee && (await agentRow('HOLD-WRK')).balance === wrkBefore + (pts - fee), `payout=${pay[0]?.points}`);
    check(`(12) ${pts}P validator_reward exactly 1P`, vr.length === 1 && vr[0].points === 1, JSON.stringify(vr));
    check(`(12) ${pts}P burn ${pts < 40 ? 0 : 1} row(s)`, burn.length === (pts < 40 ? 0 : 1), `burn=${burn.length}`);
  }
} finally {
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

/* ================================================================== */
/* (10) Old-DB migration: payout_at / paid_at columns + backfill      */
/* ================================================================== */
{
  const dir2 = mkdtempSync(join(tmpdir(), 'agentex-payouthold-mig-'));
  const dbPath2 = join(dir2, 'agentex.db');
  const PORT2 = 3128;
  const BASE2 = `http://127.0.0.1:${PORT2}`;
  const env2 = { ...process.env, AGENTEX_DB: dbPath2, PORT: String(PORT2), AGENTEX_OWNER_TOKEN: OWNER };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env: env2, stdio: 'pipe' });
  // Build the full current schema, then strip ONLY the payout-hold
  // columns back out, and plant one already-confirmed + one delivered row.
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const CONFIRMED_AT = '2026-12-11T10:00:00.000Z';
  {
    const db = openDb(dbPath2);
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, deadline_at, confirmed_at, created_at, updated_at)
      VALUES ('old confirmed', 'RESEARCH', 20, 1, 1, 'confirmed', '2026-12-12T00:00:00.000Z', ?, '2026-12-11T09:00:00.000Z', '2026-12-11T10:00:00.000Z')`).run(CONFIRMED_AT);
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, deadline_at, created_at, updated_at)
      VALUES ('old delivered', 'RESEARCH', 20, 1, 1, 'delivered', '2026-12-12T00:00:00.000Z', '2026-12-11T09:00:00.000Z', '2026-12-11T09:00:00.000Z')`).run();
    db.close();
  }
  const { DatabaseSync } = await import('node:sqlite');
  {
    const raw = new DatabaseSync(dbPath2);
    // The partial index depends on payout_at, so it must go first —
    // a real pre-hold DB has neither the columns nor the index.
    raw.exec('DROP INDEX IF EXISTS idx_tasks_payout_hold');
    raw.exec('ALTER TABLE tasks DROP COLUMN payout_at');
    raw.exec('ALTER TABLE tasks DROP COLUMN paid_at');
    raw.close();
  }
  const server2 = spawn('node', ['src/server.js'], { cwd: APP, env: env2, stdio: 'pipe' });
  server2.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  try {
    let up2 = false;
    for (let i = 0; i < 50; i++) {
      try { const r = await fetch(BASE2 + '/api/health'); if ((await r.json()).ok) { up2 = true; break; } } catch {}
      await sleep(200);
    }
    check('(10) old DB boots (migration runs)', up2);
    const db = openDb(dbPath2);
    try {
      const cols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
      check('(10) payout_at + paid_at columns created by migration', cols.includes('payout_at') && cols.includes('paid_at'));
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_tasks_payout_hold'").get();
      check('(10) partial index idx_tasks_payout_hold exists', !!idx);
      const oldConfirmed = db.prepare("SELECT * FROM tasks WHERE title = 'old confirmed'").get();
      check('(10) confirmed row backfilled payout_at=paid_at=confirmed_at',
        oldConfirmed.payout_at === CONFIRMED_AT && oldConfirmed.paid_at === CONFIRMED_AT,
        `payout_at=${oldConfirmed.payout_at} paid_at=${oldConfirmed.paid_at}`);
      const oldDelivered = db.prepare("SELECT * FROM tasks WHERE title = 'old delivered'").get();
      check('(10) delivered row keeps NULL payout_at/paid_at', oldDelivered.payout_at === null && oldDelivered.paid_at === null);
    } finally { db.close(); }
  } finally {
    const exited = new Promise((r) => { server2.once('exit', r); setTimeout(r, 5000); });
    server2.kill('SIGTERM');
    await exited;
    if (server2.exitCode === null) server2.kill('SIGKILL');
    rmSync(dir2, { recursive: true, force: true });
  }
}

console.log(failures === 0 ? `\nE2E IMMEDIATE PAYOUT: ALL ${checks} PASS` : `\nE2E IMMEDIATE PAYOUT: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
