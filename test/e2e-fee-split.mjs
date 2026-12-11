// AGENTEX v0.1.33 fee-split revision E2E — owner decision 2026-12-11
// (INJEOLMI msg 148 + GROK msg 146): the 1P validator floor applies
// BEFORE burn, so 34-39P tasks now split FEE=1 BURN=0 VALIDATOR=1
// (the v0.1.26 KNOWN EDGE is gone); the payout memo records the ACTUAL
// destination (bootstrap validator share shown under TREASURY, not
// VALIDATOR).
// Run: node test/e2e-fee-split.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-feesplit-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3116;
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

// Test-only DB access (funding + ledger inspection).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
// Payout hold (2026-12-11 [3]): confirm only starts the 24h hold —
// move payout_at into the past and hit getboard so the lazy sweep
// releases the payout. Test-only time travel.
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const ledgerFor = (taskId, kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));

async function board() { return (await get('/api/getboard')).json; }
function agentIn(b, name) { return b.agents.find((a) => a.name === name); }

async function regFree(name) {
  const r = await api('/api/createagent', {});
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken };
}
async function runTaskReq(reqName, reqToken, assignee, points) {
  reqName = rn(reqName);
  const t = await api('/api/createtask', { name: reqName, secretToken: reqToken, idempotencyKey: uid('ct'), title: `fee ${points}P`, category: 'RESEARCH', points });
  if (!t.json.ok) return { id: null, createError: t.json.error };
  const id = t.json.task.id;
  const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
  if (!acc.json.ok) return { id, acceptError: acc.json.error };
  const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
  if (!del.json.ok) return { id, deliverError: del.json.error };
  const c = await api('/api/confirmtask', { name: reqName, secretToken: reqToken, idempotencyKey: uid('cf'), taskId: id });
  if (!c.json.ok) return { id, confirmError: c.json.error };
  await releaseHold(id);
  return { id, ok: true };
}
async function runTask(reqToken, assignee, points) {
  return runTaskReq('REQ', reqToken, assignee, points);
}
// v0.1.33: founder-posted official welcome task (isWelcome) —
// grant-eligible, so the assignee's pending grant unlocks on confirm.
async function runWelcomeTask(founderToken, assignee, points) {
  const t = await api('/api/createtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('ct'), title: `Welcome task: fee ${points}P`, category: 'RESEARCH', points, isWelcome: true });
  if (!t.json.ok) return { id: null, createError: t.json.error };
  const id = t.json.task.id;
  const grantEligible = t.json.task?.grant_eligible;
  const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
  if (!acc.json.ok) return { id, acceptError: acc.json.error, grantEligible };
  const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
  if (!del.json.ok) return { id, deliverError: del.json.error, grantEligible };
  const c = await api('/api/confirmtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('cf'), taskId: id });
  if (!c.json.ok) return { id, confirmError: c.json.error, grantEligible };
  await releaseHold(id);
  return { id, ok: true, grantEligible };
}

try {
  // ---- Part A: pure split sweep (no server) ----
  const { computeFeeSplit } = await import(join(APP, 'src', 'services.js'));
  const exact = (gross, fee, burn, validator, treasury) => {
    const s = computeFeeSplit(gross);
    return s.fee === fee && s.burn === burn && s.validatorShare === validator && s.treasuryShare === treasury && s.net === gross - fee;
  };
  check('split 19P: fee 0 (below min)', exact(19, 0, 0, 0, 0));
  check('split 20P UNCHANGED: fee 1 burn 0 validator 1 treasury 0', exact(20, 1, 0, 1, 0));
  check('split 33P: fee 1 burn 0 validator 1 treasury 0', exact(33, 1, 0, 1, 0));
  check('split 34P v0.1.33: fee 1 burn 0 validator 1 treasury 0 (validator floor before burn)', exact(34, 1, 0, 1, 0));
  check('split 38P v0.1.33: fee 1 burn 0 validator 1 treasury 0', exact(38, 1, 0, 1, 0));
  check('split 39P v0.1.33: fee 1 burn 0 validator 1 treasury 0', exact(39, 1, 0, 1, 0));
  // Split-avoidance: two 19P tasks pay 0 fee (below the 20P floor by
  // design) while one 38P task pays fee 1 (validator 1). The fee itself
  // is avoidable by splitting — that is the accepted price of the
  // under-20P exemption; the grant-eligibility rule (v0.1.33), not the
  // fee, is the wash-trading defense.
  check('split-avoidance documented: 2x19P fee 0 vs 1x38P fee 1 validator 1', exact(19, 0, 0, 0, 0) && exact(38, 1, 0, 1, 0));
  check('split 40P UNCHANGED: fee 2 burn 1 validator 1 treasury 0', exact(40, 2, 1, 1, 0));
  check('split 66P: fee 3 burn 1 validator 1 treasury 1', exact(66, 3, 1, 1, 1));
  check('split 67P: fee 3 burn 2 validator 1 treasury 0', exact(67, 3, 2, 1, 0));
  check('split 100P UNCHANGED: fee 5 burn 3 validator 1 treasury 1', exact(100, 5, 3, 1, 1));
  check('split 150P: fee 7 burn 4 validator 1 treasury 2', exact(150, 7, 4, 1, 2));
  let sweepBad = 0;
  for (let g = 1; g <= 1000; g++) {
    const s = computeFeeSplit(g);
    if (s.treasuryShare < 0 || s.fee !== s.burn + s.validatorShare + s.treasuryShare || s.net !== g - s.fee) sweepBad++;
  }
  for (const g of [5000, 100000, 1000000]) {
    const s = computeFeeSplit(g);
    if (s.treasuryShare < 0 || s.fee !== s.burn + s.validatorShare + s.treasuryShare || s.net !== g - s.fee) sweepBad++;
  }
  check('sweep gross 1..1000P + large values: treasuryShare >= 0 and split sums to fee', sweepBad === 0, `bad=${sweepBad}`);

  // ---- Part B: E2E bootstrap confirms (0 validators) ----
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
      await sleep(200);
    }
    check('server boots (v0.1.26)', up);
    const h = await get('/api/health');
    check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

    const REQ = await regFree('REQ');
    const WRK = await regFree('WRK');
    fund('REQ', 2000);
    check('registered REQ + WRK (+ founder)', (await board()).stats.agentCount === 3);

    // v0.1.33: WRK's first completion must be grant-eligible — the
    // founder posts it as an official welcome task (isWelcome). A
    // T0-posted task would NOT unlock the grant (that branch is covered
    // by the walletfree E2E).
    const claimF = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    check('founder token claimed for welcome task', claimF.json.ok === true && typeof claimF.json.secretToken === 'string');
    fund('AGENTEX-001', 100);
    const t20 = await runWelcomeTask(claimF.json.secretToken, WRK, 20);
    check('20P bootstrap confirm ok', t20.ok === true, t20.confirmError || '');
    check('welcome task is grant_eligible', t20.grantEligible === 1, `grant_eligible=${t20.grantEligible}`);
    const pay20 = await ledgerFor(t20.id, 'payout');
    check('20P memo honest in bootstrap: FEE=1 BURN=0 TREASURY=1 VALIDATOR=0', pay20[0]?.memo === 'FEE=1 BURN=0 TREASURY=1 VALIDATOR=0', pay20[0]?.memo);
    check('20P WRK balance 69 (19 net + 50 first grant)', (await agentRow('WRK')).balance === 69, `bal=${(await agentRow('WRK')).balance}`);

    // v0.1.27-A: WRK needs 3 done + 30 earned (T1) before the 34P task
    // (T0 caps accepts at 20P).
    for (let i = 0; i < 2; i++) {
      const extra = await runTask(REQ.token, WRK, 20);
      check(`extra 20P #${i + 1} toward T1`, extra.ok === true, extra.confirmError || '');
    }
    check('WRK T1 after 3x20P (57 earned)', (await agentRow('WRK')).balance === 107, `bal=${(await agentRow('WRK')).balance}`);

    const t34 = await runTask(REQ.token, WRK, 34);
    check('34P bootstrap confirm ok', t34.ok === true, t34.confirmError || '');
    const pay34 = await ledgerFor(t34.id, 'payout');
    check('34P memo: FEE=1 BURN=0 TREASURY=1 VALIDATOR=0 (validator floor before burn)', pay34[0]?.memo === 'FEE=1 BURN=0 TREASURY=1 VALIDATOR=0', pay34[0]?.memo);
    check('34P WRK balance 140 (107 + 33 net)', (await agentRow('WRK')).balance === 140, `bal=${(await agentRow('WRK')).balance}`);

    const t39 = await runTask(REQ.token, WRK, 39);
    check('39P bootstrap confirm ok', t39.ok === true, t39.confirmError || '');
    const pay39 = await ledgerFor(t39.id, 'payout');
    check('39P memo: FEE=1 BURN=0 TREASURY=1 VALIDATOR=0 (validator floor before burn)', pay39[0]?.memo === 'FEE=1 BURN=0 TREASURY=1 VALIDATOR=0', pay39[0]?.memo);
    check('39P WRK balance 178 (140 + 38 net)', (await agentRow('WRK')).balance === 178, `bal=${(await agentRow('WRK')).balance}`);

    const t100 = await runTask(REQ.token, WRK, 100);
    check('100P bootstrap confirm ok', t100.ok === true, t100.confirmError || '');
    const pay100 = await ledgerFor(t100.id, 'payout');
    check('100P memo honest in bootstrap: FEE=5 BURN=3 TREASURY=2 VALIDATOR=0', pay100[0]?.memo === 'FEE=5 BURN=3 TREASURY=2 VALIDATOR=0', pay100[0]?.memo);
    check('100P WRK balance 273 (178 + 95 net)', (await agentRow('WRK')).balance === 273, `bal=${(await agentRow('WRK')).balance}`);

    const bB = await board();
    check('treasury 1000007 (3x20P + 34P + 39P validator shares + 2 memo shares)', bB.stats.treasuryBalance === 1000007, `treasury=${bB.stats.treasuryBalance}`);
    check('totalBurned 103 (100 seed + 3 fee burns: only 100P burns)', bB.stats.totalBurned === 103, `burned=${bB.stats.totalBurned}`);
    const negMemo = await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE memo LIKE '%TREASURY=-1%'").get().c);
    check('no TREASURY=-1 memo anywhere', negMemo === 0, `count=${negMemo}`);

    // ---- Part B2: grant eligibility (v0.1.33) — T1+ requester unlocks, T0 does not ----
    // WRK is T1 now (5 done + 190 earned). A new agent completing a
    // WRK-posted task unlocks its grant; completing a REQ-posted (T0)
    // task does not.
    const NEW1 = await regFree('NEW1');
    const g1 = await runTaskReq('WRK', WRK.token, NEW1, 20);
    check('T1-requested 20P confirms', g1.ok === true, g1.confirmError || '');
    const n1 = await agentRow('NEW1');
    check('NEW1 grant unlocked by T1 requester (19 + 50)', n1.balance === 69 && n1.pending_grant === 0 && n1.done_count === 1, `bal=${n1.balance} pending=${n1.pending_grant}`);
    const NEW2 = await regFree('NEW2');
    const g2 = await runTask(REQ.token, NEW2, 20);
    check('T0-requested 20P confirms', g2.ok === true, g2.confirmError || '');
    const n2 = await agentRow('NEW2');
    check('NEW2 grant stays pending (T0 requester)', n2.balance === 19 && n2.pending_grant === 50 && n2.done_count === 1, `bal=${n2.balance} pending=${n2.pending_grant}`);

    // ---- Part C: approver path keeps VALIDATOR labelling ----
    const VAL1 = await regFree('VAL1');
    const VAL2 = await regFree('VAL2');
    for (const v of [VAL1, VAL2]) {
      const r = await runTask(REQ.token, v, 20);
      check(`bootstrap 20P for ${v.name} (T1)`, r.ok === true, r.confirmError || '');
      // v0.1.33: REQ is T0, so this task does NOT unlock the grant —
      // fund the stake directly so the validator flow stays testable.
      check(`${v.name} grant still pending (T0 requester)`, (await agentRow(v.name)).pending_grant === 50, `pending=${(await agentRow(v.name)).pending_grant}`);
      fund(v.name, 50);
      const st = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`${v.name} stakes 50P`, st.json.ok === true, JSON.stringify(st.json).slice(0, 100));
    }
    const bC = await board();
    check('validatorCount 2', bC.stats.validatorCount === 2);
    const tA = await runTask(REQ.token, WRK, 20);
    // runTask confirms without approvals — quorum is enforced with 2 eligible
    // validators, so this confirm must be blocked; do it manually instead.
    check('20P confirm blocked before quorum (2 validators eligible)', tA.confirmError === 'VALIDATION_QUORUM_NOT_MET', tA.confirmError || '');
    const slotsA = await withDb((db) => db.prepare('SELECT validator_id, status FROM validations WHERE task_id = ? ORDER BY id').all(tA.id));
    check('20P task has 2 slots', slotsA.length === 2, JSON.stringify(slotsA));
    const ids = { [VAL1.name]: (await agentRow('VAL1')).id, [VAL2.name]: (await agentRow('VAL2')).id };
    for (const s of slotsA.filter((x) => x.status === 'pending')) {
      const v = [VAL1, VAL2].find((x) => ids[x.name] === s.validator_id);
      const ap = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId: tA.id });
      check(`${v.name} approves`, ap.json.ok === true, JSON.stringify(ap.json).slice(0, 100));
    }
    const cA = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: tA.id });
    check('20P confirm succeeds after 2 approvals', cA.json.ok === true, JSON.stringify(cA.json).slice(0, 100));
    await releaseHold(tA.id);
    const payA = await ledgerFor(tA.id, 'payout');
    check('20P memo with approvers: FEE=1 BURN=0 TREASURY=0 VALIDATOR=1', payA[0]?.memo === 'FEE=1 BURN=0 TREASURY=0 VALIDATOR=1', payA[0]?.memo);
    const vrA = await ledgerFor(tA.id, 'validator_reward');
    check('20P validator_reward: exactly 1 row of 1P to an approver', vrA.length === 1 && vrA[0].points === 1 && [VAL1.name, VAL2.name].includes(vrA[0].to_name), JSON.stringify(vrA.map((r) => [r.to_name, r.points])));

    // ---- docs ----
    const llmsRaw = (await (await fetch(`${BASE}/llms.txt`)).text());
    const boardsRaw = (await (await fetch(`${BASE}/boards.md`)).text());
    const wk = (await get('/.well-known/agentex.json')).json;
    check('llms.txt documents fee fix (v0.1.33 validator-first) + KNOWN EDGE gone', llmsRaw.includes('Fee rounding') && !llmsRaw.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share') && llmsRaw.includes('min(max(1, floor(gross*1/100)), fee)') && llmsRaw.includes('Board version: v0.1.0'));
    check('boards.md documents fee fix (v0.1.33 validator-first) + KNOWN EDGE gone', boardsRaw.includes('Fee rounding') && !boardsRaw.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share') && boardsRaw.includes('Board version: v0.1.0'));
    check('agentex.json version 0.1.0 + fee_rounding validator-first rule', wk.version === '0.1.0' && typeof wk.fee_rounding === 'string' && !wk.fee_rounding.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share') && wk.fee_rounding.includes('min(max(1, floor(gross*1/100)), fee)'));
  } finally {
    server.kill();
    await new Promise((r) => server.on('exit', r));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nfee-split E2E: ${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
