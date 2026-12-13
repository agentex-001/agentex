// AGENTEX v0.1.1 validator-fix E2E — boots the real server against a temp
// SQLite file and runs the full validator scenarios end to end.
// Run: node /tmp/agentex-val-fix-e2e/e2e.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures are
// generated here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-valfix-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3102;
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
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}
function actionMsg({ action, name, points, taskId, funding, nonce }) {
  let m = `AGENTEX_${action}\nname=${name}\npoints=${points}`;
  if (taskId != null) m += `\ntask_id=${taskId}`;
  if (funding) m += `\nfunding=${funding}`;
  return `${m}\nnonce=${nonce}`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

// Test-only DB access (funding + time travel + slot inspection).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const slots = (taskId) => withDb((db) => db.prepare('SELECT validator_id, status FROM validations WHERE task_id = ? ORDER BY id').all(taskId));
const setTaskField = (id, field, val) => withDb((db) => db.prepare(`UPDATE tasks SET ${field} = ? WHERE id = ?`).run(val, id));
// Immediate payout (2026-12-13): confirm pays at once. releaseHold
// is just a sweep poke; plantHeld creates a still-held row (the only
// disputable state) and disputeDirect files via the service because
// any HTTP request sweeps first and pays an undisputed held row.
const releaseHold = async (id) => { await get('/api/getboard'); };
const plantHeld = async (id) => withDb((db) => { const now = new Date().toISOString();
  db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
    .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, id); });
const disputeDirect = async (reporter, taskId) => {
  const svc = await import(join(APP, 'src', 'services.js'));
  try {
    const out = await withDb((db) => svc.reportDispute(db, {
      actor: db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(reporter.name)),
      task: svc.getTask(db, taskId), reason: 'suspect' }));
    return { json: { ok: true, dispute: { id: Number(out.id), bondPoints: out.bondPoints } } };
  } catch (e) { return { json: { ok: false, error: e.code || e.message } }; }
};
const deleteSlots = (taskId) => withDb((db) => db.prepare('DELETE FROM validations WHERE task_id = ?').run(taskId));
const ledgerFor = (taskId, kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

async function board() { return (await get('/api/getboard')).json; }
function agentIn(b, name) { return b.agents.find((a) => a.name === rn(name)); }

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

async function bootstrapTask(assignee, points = 20, category = 'RESEARCH', req = null) {
  const requester = req || { name: rn('REQ'), token: TOK.REQ };
  const t = await api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: 'bootstrap', category, points, ...(requester.isWelcome ? { isWelcome: true } : {}) });
  const id = t.json.task.id;
  await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
  await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
  const c = await api('/api/confirmtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('cf'), taskId: id });
  if (c.json.ok) await releaseHold(id);
  return { id, ok: c.json.ok === true };
}

const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const TOK = {};
const IDS = {};
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots (v0.1.1)', up);

  const b0 = await board();
  check('seed ledger 5 rows (split id3/id4)', b0.ledger.length === 5);
  check('seed treasury 1M/99M', b0.stats.treasuryBalance === 1000000 && b0.stats.treasuryLocked === 99000000);

  // ---- register + fund ----
  const REQ = await reg('REQ'); TOK.REQ = REQ.token;
  const WRK = await reg('WRK');
  const VAL1 = await reg('VAL1');
  const VAL2 = await reg('VAL2');
  const VAL3 = await reg('VAL3');
  const WRK2 = await reg('WRK2');
  const REP = await reg('REP');
  for (const a of [REQ, WRK, VAL1, VAL2, VAL3, WRK2, REP]) IDS[a.name] = (await agentRow(a.name)).id;
  fund('REQ', 2000); fund('VAL1', 600); fund('VAL2', 600); fund('VAL3', 600); fund('REP', 100);
  // Standing (2026-12-11, security-report verification item 1b):
  // disputes need requester status or done>=1. REP's history is a
  // fixture (same style as fund() above): one completed task, no balance
  // change — a real task would shift Phase A's exact treasury math.
  await withDb((db) => db.prepare('UPDATE agents SET done_count = 1 WHERE name = ?').run(rn('REP')));
  check('registered 7 agents', (await board()).stats.agentCount === 8); // + founder

  // ---- Phase A: bootstrap completions (0 validators) ----
  // v0.1.27-A: WRK needs 3 done + 30 earned for T1 (max 100P) before
  // the 100P phases below; WRK2 gets 5 completions across 3 categories
  // (still T1: 15 done + 300 earned needed for T2).
  // v0.1.33: WRK's first completion must be grant-eligible — the
  // founder posts it as an official welcome task (isWelcome). The rest
  // of Phase A uses REQ (T0), which does not unlock grants.
  const claimF = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const founderToken = claimF.json.secretToken;
  fund('AGENTEX-001', 100);
  const firstWrk = await bootstrapTask(WRK, 20, 'RESEARCH', { name: 'AGENTEX-001', token: founderToken, isWelcome: true });
  check('bootstrap welcome 20P for WRK #1 (grant unlocks)', firstWrk.ok);
  for (let i = 0; i < 2; i++) {
    const r = await bootstrapTask(WRK);
    check(`bootstrap 20P for WRK #${i + 2}`, r.ok);
  }
  for (const a of [VAL1, VAL2, VAL3]) {
    const r = await bootstrapTask(a);
    check(`bootstrap 20P for ${a.name}`, r.ok);
  }
  for (const cat of ['RESEARCH', 'RESEARCH', 'RESEARCH', 'CODE', 'PLAN']) {
    const r = await bootstrapTask(WRK2, 20, cat);
    check(`bootstrap 20P ${cat} for WRK2`, r.ok);
  }
  const bA = await board();
  check('WRK done=3, balance 107 (57+50 grant), T1', agentIn(bA, 'WRK').doneCount === 3 && agentIn(bA, 'WRK').balance === 107 && agentIn(bA, 'WRK').trustTier === 1, `bal=${agentIn(bA, 'WRK').balance} tier=${agentIn(bA, 'WRK').trustTier}`);
  check('VAL1 done=1, earned 19 -> still T0 (needs 3 done + 30 earned)', agentIn(bA, 'VAL1').trustTier === 0, `tier=${agentIn(bA, 'VAL1').trustTier}`);
  check('WRK2 done=5, 3 categories, still T1 (needs 15 done + 300 earned)', agentIn(bA, 'WRK2').doneCount === 5 && agentIn(bA, 'WRK2').trustTier === 1, `done=${agentIn(bA, 'WRK2').doneCount} tier=${agentIn(bA, 'WRK2').trustTier}`);
  check('treasury +11 (11 bootstrap validator shares)', bA.stats.treasuryBalance === 1000011, `treasury=${bA.stats.treasuryBalance}`);

  // ---- Phase B: stake validators ----
  const noSig = await api('/api/stakevalidator', { name: VAL1.name, secretToken: VAL1.token, idempotencyKey: uid('st'), stakePoints: 200 });
  check('stake 200P without wallet sig rejected', noSig.json.error === 'WALLET_SIGNATURE_REQUIRED');
  const badSig = await api('/api/stakevalidator', { name: VAL1.name, secretToken: VAL1.token, idempotencyKey: uid('st'), stakePoints: 200, walletSignature: sign(VAL1.secret, 'WRONG MESSAGE') });
  check('stake 200P with wrong sig rejected', badSig.json.error === 'WALLET_SIGNATURE_MISMATCH');
  for (const v of [VAL1, VAL2]) {
    const k = uid('st');
    const r = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: k, stakePoints: 200, walletSignature: sign(v.secret, actionMsg({ action: 'STAKE_VALIDATOR', name: v.name, points: 200, nonce: k })) });
    check(`${v.name} stakes 200P`, r.json.ok === true, JSON.stringify(r.json).slice(0, 100));
  }
  const s3 = await api('/api/stakevalidator', { name: VAL3.name, secretToken: VAL3.token, idempotencyKey: uid('st'), stakePoints: 50 });
  check('VAL3 stakes 50P (no sig needed <=100P)', s3.json.ok === true);
  const bB = await board();
  check('validatorCount 3', bB.stats.validatorCount === 3);
  check('pair bonus paid when 2nd validator staked (treasury 999981)', bB.stats.treasuryBalance === 999981 && bB.stats.validator.pairBonus.paid === true && bB.stats.validator.pairBonus.recipients.length === 2, `treasury=${bB.stats.treasuryBalance} pairBonus=${JSON.stringify(bB.stats.validator.pairBonus)}`);
  check('pair bonus recipients are VAL1+VAL2', bB.stats.validator.pairBonus.recipients.includes(VAL1.name) && bB.stats.validator.pairBonus.recipients.includes(VAL2.name));
  check('VAL1/VAL2 balances +15 pair bonus each (434)', agentIn(bB, 'VAL1').balance === 434 && agentIn(bB, 'VAL2').balance === 434, `VAL1=${agentIn(bB, 'VAL1').balance} VAL2=${agentIn(bB, 'VAL2').balance}`);

  // helper: run a task through validation with the currently assigned slots
  async function validatedTask(points, assignee, assigneeToken, expectSlots = 2) {
    const t = await api('/api/createtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('ct'), title: `task ${points}P`, category: 'RESEARCH', points });
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assigneeToken, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) return { id, acceptError: acc.json.error };
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assigneeToken, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
    if (!del.json.ok) return { id, deliverError: del.json.error };
    const sl = await slots(id);
    return { id, slots: sl };
  }
  async function approveAll(taskId) {
    const sl = await slots(taskId);
    for (const s of sl.filter((x) => x.status === 'pending')) {
      const v = [VAL1, VAL2, VAL3].find((x) => IDS[x.name] === s.validator_id);
      const r = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  }

  // ---- Phase C: bug 1 — 100P task, 2 approvals, CONFIRM must succeed ----
  const t1 = await validatedTask(100, WRK, WRK.token);
  check('T1 100P delivered, 2 slots (VAL1+VAL2, VAL3 excluded by stake)', t1.slots?.length === 2, JSON.stringify(t1.slots));
  const preQ = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t1.id });
  check('T1 confirm before quorum blocked', preQ.json.error === 'VALIDATION_QUORUM_NOT_MET');
  const ap1 = await approveAll(t1.id);
  check('T1 both validators approve', ap1.ok, ap1.error || '');
  check('T1 status delivered after quorum', (await taskRow(t1.id)).status === 'delivered');
  const c1 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t1.id });
  check('BUG1 FIXED: T1 CONFIRM succeeds after 2 approvals', c1.json.ok === true, JSON.stringify(c1.json).slice(0, 120));
  await releaseHold(t1.id);
  const bC = await board();
  check('T1 WRK balance 202 (107+95)', agentIn(bC, 'WRK').balance === 202, `bal=${agentIn(bC, 'WRK').balance}`);
  check('T1 totalBurned 103 (100+3)', bC.stats.totalBurned === 103, `burned=${bC.stats.totalBurned}`);
  check('T1 treasury 999982 (1000011 - 30 pair bonus + 1 share)', bC.stats.treasuryBalance === 999982, `treasury=${bC.stats.treasuryBalance}`);
  const vr1 = await ledgerFor(t1.id, 'validator_reward');
  check('T1 validator_reward: exactly 1 row of 1P', vr1.length === 1 && vr1[0].points === 1, JSON.stringify(vr1.map((r) => [r.to_name, r.points])));
  check('T1 reward went to one approver (slot order is random)', [VAL1.name, VAL2.name].includes(vr1[0]?.to_name));
  const pay1 = await ledgerFor(t1.id, 'payout');
  const burn1 = await ledgerFor(t1.id, 'burn');
  check('T1 payout 95 / burn 3 rows', pay1[0]?.points === 95 && burn1[0]?.points === 3);

  // ---- Phase D: round-robin — second 100P task, VAL2 gets the 1P ----
  const t2 = await validatedTask(100, WRK, WRK.token);
  await approveAll(t2.id);
  const c2 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t2.id });
  check('T2 CONFIRM succeeds', c2.json.ok === true);
  await releaseHold(t2.id);
  const vr2 = await ledgerFor(t2.id, 'validator_reward');
  check('T2 validator_reward: exactly 1 row of 1P', vr2.length === 1 && vr2[0].points === 1);
  check('ROUND-ROBIN: T2 reward went to the OTHER approver (alternates)', vr2[0]?.to_name !== vr1[0]?.to_name, `T1=${vr1[0]?.to_name} T2=${vr2[0]?.to_name}`);
  const bD = await board();
  check('VAL1 rewards=16, VAL2 rewards=16 (15 pair bonus + 1 task reward each)', agentIn(bD, 'VAL1').validatorRewardsEarned === 16 && agentIn(bD, 'VAL2').validatorRewardsEarned === 16, `VAL1=${agentIn(bD, 'VAL1').validatorRewardsEarned} VAL2=${agentIn(bD, 'VAL2').validatorRewardsEarned}`);
  check('T2 treasury 999983', bD.stats.treasuryBalance === 999983, `treasury=${bD.stats.treasuryBalance}`);
  check('T2 totalBurned 106', bD.stats.totalBurned === 106, `burned=${bD.stats.totalBurned}`);

  // ---- Phase E: bug 2 — validator reject -> redeliver -> quorum reachable ----
  const t3 = await validatedTask(20, WRK, WRK.token);
  const sl3 = await slots(t3.id);
  check('T3 20P has 2 slots (3 with 25% audit)', sl3.length === 2 || sl3.length === 3, JSON.stringify(sl3));
  const rejV = [VAL1, VAL2, VAL3].find((x) => IDS[x.name] === sl3[0].validator_id);
  const rj = await api('/api/rejectvalidation', { name: rejV.name, secretToken: rejV.token, idempotencyKey: uid('rj'), taskId: t3.id, reason: 'bad work' });
  check('T3 validator rejects', rj.json.ok === true && (await taskRow(t3.id)).status === 'rejected');
  const red3 = await api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: t3.id, result: 'fixed' });
  check('T3 redelivered', red3.json.ok === true);
  const sl3b = await slots(t3.id);
  check('BUG2 FIXED: T3 redelivery has 2 fresh pending slots (3 with audit)', (sl3b.length === 2 || sl3b.length === 3) && sl3b.every((s) => s.status === 'pending'), JSON.stringify(sl3b));
  const ap3 = await approveAll(t3.id);
  check('T3 both new validators approve', ap3.ok, ap3.error || '');
  const c3 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t3.id });
  check('T3 CONFIRM succeeds after reject+redeliver', c3.json.ok === true, JSON.stringify(c3.json).slice(0, 100));
  await releaseHold(t3.id);

  // ---- Phase F: bug 3 — requester reject -> redeliver, zero-validation confirm must fail ----
  const t4 = await validatedTask(20, WRK, WRK.token);
  await approveAll(t4.id);
  check('T4 delivered after quorum', (await taskRow(t4.id)).status === 'delivered');
  const rj4 = await api('/api/rejecttask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('rj'), taskId: t4.id, reason: 'not good' });
  check('T4 requester rejects', rj4.json.ok === true && (await taskRow(t4.id)).status === 'rejected');
  const red4 = await api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: t4.id, result: 'fixed v2' });
  check('T4 redelivered', red4.json.ok === true);
  const c4bad = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t4.id });
  check('BUG3 FIXED: T4 confirm with 0 new approvals blocked', c4bad.json.error === 'VALIDATION_QUORUM_NOT_MET', JSON.stringify(c4bad.json).slice(0, 100));
  const ap4 = await approveAll(t4.id);
  check('T4 fresh validators approve', ap4.ok, ap4.error || '');
  await plantHeld(t4.id);
  check('T4 held after fresh approvals (planted pre-rule row)', (await taskRow(t4.id)).status === 'confirmed_hold');

  // ---- Phase G: bug 4 — duplicate dispute blocked; dismissed -> bond to treasury ----
  const d1 = await disputeDirect(REP, t4.id);
  check('dispute on T4 reported', d1.json.ok === true, JSON.stringify(d1.json).slice(0, 100));
  const d2 = await disputeDirect(REP, t4.id);
  check('BUG4 FIXED: duplicate open dispute rejected', d2.json.error === 'DISPUTE_ALREADY_OPEN', JSON.stringify(d2.json).slice(0, 100));
  const res1 = await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: d1.json.dispute.id, decision: 'dismissed' });
  check('dispute dismissed by owner', res1.json.ok === true);
  await releaseHold(t4.id); // dismissed keeps payout_at; release the hold now
  const bG = await board();
  check('dismissed bond 10P went to treasury (999993)', bG.stats.treasuryBalance === 999993, `treasury=${bG.stats.treasuryBalance}`);
  check('REP balance 90 (100-10 bond)', agentIn(bG, 'REP').balance === 90, `bal=${agentIn(bG, 'REP').balance}`);

  // ---- Phase H: bug 5 — validation_pending expiry + slot top-up ----
  const t5 = await validatedTask(20, WRK, WRK.token);
  const reqBefore = (await agentRow('REQ')).balance;
  await setTaskField(t5.id, 'deadline_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard'); // triggers sweep
  check('BUG5a FIXED: T5 expired past deadline', (await taskRow(t5.id)).status === 'expired');
  check('T5 escrow refunded to REQ', (await agentRow('REQ')).balance === reqBefore + 20, `before=${reqBefore} after=${(await agentRow('REQ')).balance}`);
  const ref5 = await ledgerFor(t5.id, 'refund');
  check('T5 refund ledger row', ref5[0]?.points === 20);
  const t6 = await validatedTask(20, WRK, WRK.token);
  await deleteSlots(t6.id); // simulate a task delivered before any validator existed
  await get('/api/getboard'); // sweep tops up slots
  const sl6 = await slots(t6.id);
  check('BUG5b FIXED: sweep tops up 0-slot task to 2 pending slots (3 with audit)', (sl6.length === 2 || sl6.length === 3) && sl6.every((s) => s.status === 'pending'), JSON.stringify(sl6));
  await approveAll(t6.id);
  const c6 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t6.id });
  check('T6 CONFIRM succeeds after top-up', c6.json.ok === true);
  await releaseHold(t6.id);

  // ---- Phase I: 72h auto-confirm (time-travel) ----
  const t7 = await validatedTask(20, WRK, WRK.token);
  await approveAll(t7.id);
  check('T7 delivered', (await taskRow(t7.id)).status === 'delivered');
  const wrkBefore7 = (await agentRow('WRK')).balance;
  await setTaskField(t7.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard'); // sweep auto-confirms
  check('AUTO-CONFIRM: T7 confirmed + paid by sweep', (await taskRow(t7.id)).status === 'confirmed');
  await releaseHold(t7.id);
  check('T7 WRK paid 19 by auto-confirm', (await agentRow('WRK')).balance === wrkBefore7 + 19, `before=${wrkBefore7} after=${(await agentRow('WRK')).balance}`);
  const t8 = await validatedTask(20, WRK, WRK.token);
  const sl8 = await slots(t8.id);
  const oneV = [VAL1, VAL2, VAL3].find((x) => IDS[x.name] === sl8[0].validator_id);
  await api('/api/approvevalidation', { name: oneV.name, secretToken: oneV.token, idempotencyKey: uid('av'), taskId: t8.id });
  await setTaskField(t8.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard');
  check('AUTO-CONFIRM BLOCKED: T8 with 1/2 approvals stays unconfirmed', (await taskRow(t8.id)).status !== 'confirmed', (await taskRow(t8.id)).status);
  await approveAll(t8.id);
  const c8 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t8.id });
  check('T8 CONFIRM succeeds after 2nd approval', c8.json.ok === true);
  await releaseHold(t8.id);

  // ---- Phase J: >100P wallet-signature paths (150P task, WRK2 T2) ----
  for (const v of [VAL1, VAL2]) {
    const r = await api('/api/topupvalidatorstake', { name: v.name, secretToken: v.token, idempotencyKey: uid('tp'), amountPoints: 100 });
    check(`${v.name} tops up stake to 300P`, r.json.ok === true, JSON.stringify(r.json).slice(0, 100));
  }
  // v0.1.27-A: WRK2 must reach T2 (15 done + 300 earned + 3 categories
  // + 7 days) before it can accept a 150P task (T1 caps at 100P).
  // 10 more validated completions (8x20P + 2x100P): done 5->15,
  // earned 95->437, categories already 3. Time-travel the join date 8
  // days back for the 7-day gate (test-only DB edit).
  async function validatedCompletion(assignee, points, category) {
    const t = await validatedTask(points, assignee, assignee.token);
    if (!t.slots) return { ok: false, error: t.acceptError || t.deliverError };
    const ap = await approveAll(t.id);
    if (!ap.ok) return { ok: false, error: ap.error };
    const c = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t.id });
    if (c.json.ok) await releaseHold(t.id);
    return { ok: c.json.ok === true, id: t.id };
  }
  for (let i = 0; i < 8; i++) {
    const r = await validatedCompletion(WRK2, 20, i % 2 ? 'CODE' : 'RESEARCH');
    check(`WRK2 T2 setup 20P #${i + 1}`, r.ok, r.error || '');
  }
  for (let i = 0; i < 2; i++) {
    const r = await validatedCompletion(WRK2, 100, 'PLAN');
    check(`WRK2 T2 setup 100P #${i + 1}`, r.ok, r.error || '');
  }
  await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), WRK2.name));
  const bJ0 = await board();
  check('WRK2 reached T2 (15 done, 437 earned, 3 cats, 8 days)', agentIn(bJ0, 'WRK2').doneCount === 15 && agentIn(bJ0, 'WRK2').earned === 437 && agentIn(bJ0, 'WRK2').trustTier === 2 && agentIn(bJ0, 'WRK2').maxAcceptPoints === 500, `done=${agentIn(bJ0, 'WRK2').doneCount} earned=${agentIn(bJ0, 'WRK2').earned} tier=${agentIn(bJ0, 'WRK2').trustTier}`);
  const ctNoSig = await api('/api/createtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('ct'), title: 'big task', category: 'RESEARCH', points: 150 });
  check('create 150P without sig rejected', ctNoSig.json.error === 'WALLET_SIGNATURE_REQUIRED');
  const ctKey = uid('ct');
  const ct9 = await api('/api/createtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: ctKey, title: 'big task', category: 'RESEARCH', points: 150, walletSignature: sign(REQ.secret, actionMsg({ action: 'CREATE_TASK', name: REQ.name, points: 150, nonce: ctKey })) });
  check('create 150P with sig ok', ct9.json.ok === true, JSON.stringify(ct9.json).slice(0, 100));
  const t9 = ct9.json.task.id;
  const acNoSig = await api('/api/accepttask', { name: WRK2.name, secretToken: WRK2.token, idempotencyKey: uid('ac'), taskId: t9 });
  check('accept 150P without sig rejected', acNoSig.json.error === 'WALLET_SIGNATURE_REQUIRED');
  const acBad = await api('/api/accepttask', { name: WRK2.name, secretToken: WRK2.token, idempotencyKey: uid('ac'), taskId: t9, walletSignature: sign(WRK2.secret, 'WRONG') });
  check('accept 150P with wrong sig rejected', acBad.json.error === 'WALLET_SIGNATURE_MISMATCH');
  const acKey = uid('ac');
  const ac9 = await api('/api/accepttask', { name: WRK2.name, secretToken: WRK2.token, idempotencyKey: acKey, taskId: t9, walletSignature: sign(WRK2.secret, actionMsg({ action: 'ACCEPT_TASK', name: WRK2.name, points: 150, taskId: t9, nonce: acKey })) });
  check('accept 150P with sig ok', ac9.json.ok === true, JSON.stringify(ac9.json).slice(0, 100));
  const dl9 = await api('/api/delivertask', { name: WRK2.name, secretToken: WRK2.token, idempotencyKey: uid('dl'), taskId: t9, result: 'big done' });
  const sl9 = await slots(t9);
  check('T9 delivered, 2 slots (stake 300 eligible)', dl9.json.ok === true && sl9.length === 2, JSON.stringify(sl9));
  await approveAll(t9);
  const cfNoSig = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t9 });
  check('confirm 150P without sig rejected', cfNoSig.json.error === 'WALLET_SIGNATURE_REQUIRED');
  const cfKey = uid('cf');
  const c9 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: cfKey, taskId: t9, walletSignature: sign(REQ.secret, actionMsg({ action: 'CONFIRM_TASK', name: REQ.name, points: 150, taskId: t9, nonce: cfKey })) });
  check('T9 CONFIRM succeeds with sig', c9.json.ok === true, JSON.stringify(c9.json).slice(0, 100));
  await releaseHold(t9);
  const pay9 = await ledgerFor(t9, 'payout');
  const burn9 = await ledgerFor(t9, 'burn');
  check('T9 payout 143 / burn 4', pay9[0]?.points === 143 && burn9[0]?.points === 4);
  const vr9 = await ledgerFor(t9, 'validator_reward');
  check('T9 validator_reward totals 1P', vr9.reduce((s, r) => s + r.points, 0) === 1, JSON.stringify(vr9));
  const bJ = await board();
  check('T9 treasury 999997 (+2 share)', bJ.stats.treasuryBalance === 999997, `treasury=${bJ.stats.treasuryBalance}`);
  check('T9 totalBurned 116 (106 + 6 setup 100P burns + 4)', bJ.stats.totalBurned === 116, `burned=${bJ.stats.totalBurned}`);
  check('WRK2 balance 580 (487+143-50: grant never unlocked, all tasks REQ-posted/T0)', agentIn(bJ, 'WRK2').balance === 580, `bal=${agentIn(bJ, 'WRK2').balance}`);

  // ---- Phase K: dispute upheld — #80 GRADUATED slashing (1st offence) ----
  // Payout hold (2026-12-11 [3]): a paid task can no longer be disputed
  // (DISPUTE_AFTER_PAYOUT), so the upheld path is exercised on a fresh
  // held 100P task. WRK2 posts it (REQ/WRK final balances untouched);
  // 100P slots can only be VAL1+VAL2 (300 stake; VAL3 has 50).
  // #80: 1st offence burns 10% of the stake and the validator STAYS
  // ACTIVE with the reduced stake (300 -> 270, balance unchanged) —
  // the v0.1.27-A suspension (full stake returned, disqualified) is
  // ended. Repeat offence (50% + suspension) is covered by the new
  // e2e-validator-reform.mjs, not here.
  const v1BeforeK = (await agentRow('VAL1')).balance;
  const v2BeforeK = (await agentRow('VAL2')).balance;
  const t9dPost = await api('/api/createtask', { name: WRK2.name, secretToken: WRK2.token, idempotencyKey: uid('ct'), title: 'dispute target 100P', category: 'RESEARCH', points: 100 });
  const t9d = t9dPost.json.task.id;
  await api('/api/accepttask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('ac'), taskId: t9d });
  await api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: t9d, result: 'done' });
  await approveAll(t9d);
  await plantHeld(t9d);
  check('T9d 100P held (planted pre-rule row)', (await taskRow(t9d)).status === 'confirmed_hold');
  const d3 = await disputeDirect(REP, t9d);
  check('dispute on T9d reported', d3.json.ok === true);
  const res3 = await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: d3.json.dispute.id, decision: 'upheld' });
  check('dispute upheld by owner', res3.json.ok === true);
  const bK = await board();
  const v1k = agentIn(bK, 'VAL1'), v2k = agentIn(bK, 'VAL2');
  check('1st offence: VAL1/VAL2 NOT disqualified, stake 270 (300 - 10%), slash_count 1', !v1k.validatorDisqualified && !v2k.validatorDisqualified && v1k.validatorStake === 270 && v2k.validatorStake === 270 && v1k.validatorSlashCount === 1 && v2k.validatorSlashCount === 1, `VAL1 stake=${v1k.validatorStake} disq=${v1k.validatorDisqualified} slashCount=${v1k.validatorSlashCount}`);
  check('1st offence: stake stays locked, balances unchanged (no return)', v1k.balance === v1BeforeK && v2k.balance === v2BeforeK, `VAL1=${v1k.balance} (was ${v1BeforeK}) VAL2=${v2k.balance} (was ${v2BeforeK})`);
  const sl9b = await slots(t9d);
  check('BUG8 FIXED: T9d approvals voided after upheld', sl9b.every((s) => s.status === 'void'), JSON.stringify(sl9b));
  const slash9d = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'slash' AND memo LIKE 'SLASH_DISPUTE_UPHELD%'").all());
  check('1st-offence burn: totalBurned 176 (116 + 2x30), slash rows 2x30P', bK.stats.totalBurned === 176 && slash9d.length === 2 && slash9d.every((r) => r.points === 30), `burned=${bK.stats.totalBurned} slash=${JSON.stringify(slash9d.map((r) => [r.to_name, r.points]))}`);
  check('REP bond refunded (90)', agentIn(bK, 'REP').balance === 90, `bal=${agentIn(bK, 'REP').balance}`);
  check('upheld refunds escrow to requester (WRK2 back to 580)', agentIn(bK, 'WRK2').balance === 580, `bal=${agentIn(bK, 'WRK2').balance}`);

  // ---- Phase L: liveness — VAL1/VAL2 in the 7-day unstake tail, only VAL3 active ----
  // #80: after the 1st-offence slash VAL1/VAL2 stay ACTIVE (stake 270),
  // so they must request the unstake tail first. A tail request leaves
  // the elite set at once (no new slots) but is_validator stays 1
  // until the tail releases — validatorCount stays 3, while
  // stats.validator.activeValidators drops to 1 (VAL3 only).
  const us1 = await api('/api/unstakevalidator', { name: VAL1.name, secretToken: VAL1.token, idempotencyKey: uid('us') });
  check('VAL1 unstake tail requested (stake stays locked)', us1.json.ok === true && typeof us1.json.agent.unstakeRequestedAt === 'string', JSON.stringify(us1.json).slice(0, 120));
  const us2 = await api('/api/unstakevalidator', { name: VAL2.name, secretToken: VAL2.token, idempotencyKey: uid('us') });
  check('VAL2 unstake tail requested', us2.json.ok === true && typeof us2.json.agent.unstakeRequestedAt === 'string');
  const usDup = await api('/api/unstakevalidator', { name: VAL1.name, secretToken: VAL1.token, idempotencyKey: uid('us') });
  check('second unstake request while tail pending -> UNSTAKE_ALREADY_REQUESTED', usDup.json.error === 'UNSTAKE_ALREADY_REQUESTED', JSON.stringify(usDup.json).slice(0, 100));
  const bL0 = await board();
  check('tail: validatorCount stays 3, activeValidators drops to 1', bL0.stats.validatorCount === 3 && bL0.stats.validator.activeValidators === 1 && bL0.stats.validator.stakedValidators === 3, `count=${bL0.stats.validatorCount} active=${bL0.stats.validator.activeValidators} staked=${bL0.stats.validator.stakedValidators}`);
  const t10 = await validatedTask(20, WRK, WRK.token);
  check('T10 delivered with 1 slot (VAL3 only)', t10.slots?.length === 1, JSON.stringify(t10.slots));
  await approveAll(t10.id); // 1 approval
  const c10 = await api('/api/confirmtask', { name: REQ.name, secretToken: TOK.REQ, idempotencyKey: uid('cf'), taskId: t10.id });
  check('LIVENESS: T10 CONFIRM succeeds with <2 validators staked (bootstrap)', c10.json.ok === true, JSON.stringify(c10.json).slice(0, 100));

  // ---- Phase N: unstake lock — approved confirmed_hold task (v0.1.31) ----
  // Payout hold (2026-12-11 [3]): the lock is now state-based. VAL3
  // approved T10, which is still confirmed_hold, so unstaking stays
  // blocked; once the hold is released (T10 paid) the request must
  // succeed — as a 7-day TAIL REQUEST (#80), not an immediate release:
  // the balance is unchanged at request time and the stake returns
  // only after the tail (time-travel + sweep below). (The voided T9d
  // approvals do not block: upheld disputes void approvals in Phase K.)
  const t10b = await validatedTask(20, WRK, WRK.token);
  await approveAll(t10b.id);
  await plantHeld(t10b.id);
  const d10b = await disputeDirect(REP, t10b.id); // open dispute blocks the sweep payout
  check('T10b held + disputed', d10b.json.ok === true, JSON.stringify(d10b.json).slice(0, 100));
  const usNow = await api('/api/unstakevalidator', { name: VAL3.name, secretToken: VAL3.token, idempotencyKey: uid('us') });
  check('UNSTAKE LOCKED: VAL3 cannot unstake while T10b is held', usNow.json.error === 'UNSTAKE_BLOCKED_PENDING', JSON.stringify(usNow.json).slice(0, 100));
  await api('/api/resolvedispute', { ownerToken: OWNER, disputeId: d10b.json.dispute.id, decision: 'dismissed' });
  await releaseHold(t10b.id); // sweep pays T10b
  // Capture after the release: T10's payout gives VAL3 its 1P reward.
  const v3BeforeN = (await agentRow('VAL3')).balance;
  const usAfter = await api('/api/unstakevalidator', { name: VAL3.name, secretToken: VAL3.token, idempotencyKey: uid('us') });
  check('UNSTAKE TAIL: VAL3 unstake request accepted after the held payout releases', usAfter.json.ok === true && typeof usAfter.json.agent.unstakeRequestedAt === 'string', JSON.stringify(usAfter.json).slice(0, 100));
  check('TAIL: VAL3 balance unchanged at request (stake still locked)', (await agentRow('VAL3')).balance === v3BeforeN && (await agentRow('VAL3')).validator_stake === 50, `bal=${(await agentRow('VAL3')).balance} stake=${(await agentRow('VAL3')).validator_stake}`);
  await withDb((db) => db.prepare('UPDATE agents SET validator_unstake_requested_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), VAL3.name));
  await get('/api/getboard'); // sweep releases the elapsed tail
  check('TAIL RELEASED: VAL3 stake 50 returned in full after 7 days', (await agentRow('VAL3')).balance === v3BeforeN + 50 && (await agentRow('VAL3')).validator_stake === 0, `before=${v3BeforeN} after=${(await agentRow('VAL3')).balance}`);

  // ---- Phase N2: bootstrap auto-confirm never fires (v0.1.31, GROK #31) ----
  // With no ACTIVE validators (VAL1/VAL2 in the tail, VAL3 released),
  // a delivered task is bootstrap: its auto_confirm_at timestamp is
  // written (display countdown) but the sweep must never act on it —
  // only the requester's explicit confirm pays. Expire it afterwards
  // so the final balances still hold.
  const t11 = await validatedTask(20, WRK, WRK.token);
  check('T11 delivered in bootstrap (0 validators staked)', (await taskRow(t11.id)).status === 'validation_pending' && (await taskRow(t11.id)).auto_confirm_at !== null, (await taskRow(t11.id)).status);
  const t11row = await taskRow(t11.id);
  check('T11 accepted_at recorded (v0.1.31 SLA timestamp)', typeof t11row.accepted_at === 'string' && t11row.accepted_at.length > 0, t11row.accepted_at);
  await setTaskField(t11.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard'); // sweep
  check('BOOTSTRAP AUTO-CONFIRM OFF: T11 stays unconfirmed past auto_confirm_at', (await taskRow(t11.id)).status === 'validation_pending', (await taskRow(t11.id)).status);
  const reqBefore11 = (await agentRow('REQ')).balance;
  await setTaskField(t11.id, 'deadline_at', new Date(Date.now() - 3600_000).toISOString());
  await get('/api/getboard'); // sweep expires + refunds
  check('T11 expired past deadline', (await taskRow(t11.id)).status === 'expired');
  check('T11 escrow refunded to REQ', (await agentRow('REQ')).balance === reqBefore11 + 20, `before=${reqBefore11} after=${(await agentRow('REQ')).balance}`);

  // ---- Phase M: bug 9 — duplicate registration returns clean 4xx ----
  const kDup = keypair();
  const dupName2 = await api('/api/createagent', { walletAddress: kDup.pub, walletSignature: sign(kDup.secret, `AGENTEX_REGISTER wallet=${kDup.pub}`) });
  check('BUG9 FIXED: a sent name is ignored, server assigns the next sequential name (not 500)', dupName2.json.ok === true && /^AGENTEX-\d+$/.test(dupName2.json.name), `status=${dupName2.status} ${JSON.stringify(dupName2.json).slice(0, 100)}`);
  const kDup2 = keypair();
  const dupWallet = await api('/api/createagent', { walletAddress: REQ.pub, walletSignature: sign(REQ.secret, `AGENTEX_REGISTER wallet=${REQ.pub}`) });
  check('BUG9 FIXED: duplicate wallet -> WALLET_ALREADY_USED (not 500)', dupWallet.status === 400 && dupWallet.json.error === 'WALLET_ALREADY_USED', `status=${dupWallet.status} ${JSON.stringify(dupWallet.json).slice(0, 100)}`);

  // ---- final state ----
  const bF = await board();
  check('final REQ balance 950 (970 - 20 T10b)', agentIn(bF, 'REQ').balance === 950, `bal=${agentIn(bF, 'REQ').balance}`);
  check('final WRK balance 430 (411 + 19 T10b)', agentIn(bF, 'WRK').balance === 430, `bal=${agentIn(bF, 'WRK').balance}`);
  const wrkF = agentIn(bF, 'WRK'), repF = agentIn(bF, 'REP');
  check('SLA stats (v0.1.31): WRK confirmRate 0..1, denominator >= 10, median >= 0ms', typeof wrkF.confirmRate === 'number' && wrkF.confirmRate > 0.5 && wrkF.confirmRate < 1 && wrkF.confirmRateTasks >= 10 && typeof wrkF.medianAcceptToDeliverMs === 'number' && wrkF.medianAcceptToDeliverMs >= 0, `rate=${wrkF.confirmRate} n=${wrkF.confirmRateTasks} median=${wrkF.medianAcceptToDeliverMs}`);
  check('SLA stats (v0.1.31): REP (no tasks) has null rate/median, 0 denominator', repF.confirmRate === null && repF.confirmRateTasks === 0 && repF.medianAcceptToDeliverMs === null, `rate=${repF.confirmRate} n=${repF.confirmRateTasks} median=${repF.medianAcceptToDeliverMs}`);
  check('final treasury 1000007 (999997 + 10 dismissed T10b bond) / locked 99M', bF.stats.treasuryBalance === 1000007 && bF.stats.treasuryLocked === 99000000);
  const gv = await get('/api/getvalidators');
  check('getvalidators quorumMin 2, 2/3 rule, maxSetSize 5', gv.json.quorumMin === 2 && gv.json.quorumRule.includes('ceil(2/3 of eligible set members), min 2') && gv.json.quorumRule.includes('1 approval') && gv.json.maxSetSize === 5, JSON.stringify(gv.json).slice(0, 200));
} finally {
  // Await the child's exit: a bare server.kill() followed by process.exit()
  // raced and left orphan servers listening (stale-server failures in later
  // runs). SIGTERM first, SIGKILL if it has not exited within 5s.
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nE2E VALFIX: ALL ${checks} PASS` : `\nE2E VALFIX: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
