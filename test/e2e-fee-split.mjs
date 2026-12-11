// AGENTEX v0.1.26 fee-split fix E2E — owner decision 2026-12-11 (Option 1):
// the 1P validator floor applies only within what remains after burn, so
// treasuryShare can never go negative (34-39P used to compute -1); and the
// payout memo now records the ACTUAL destination (bootstrap validator share
// shown under TREASURY, not VALIDATOR).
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
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, name));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name));
const ledgerFor = (taskId, kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));

async function board() { return (await get('/api/getboard')).json; }
function agentIn(b, name) { return b.agents.find((a) => a.name === name); }

async function regFree(name) {
  const r = await api('/api/createagent', { name });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  return { name, token: r.json.secretToken };
}
async function runTask(reqToken, assignee, points) {
  const t = await api('/api/createtask', { name: 'REQ', secretToken: reqToken, idempotencyKey: uid('ct'), title: `fee ${points}P`, category: 'RESEARCH', points });
  if (!t.json.ok) return { id: null, createError: t.json.error };
  const id = t.json.task.id;
  const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
  if (!acc.json.ok) return { id, acceptError: acc.json.error };
  const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
  if (!del.json.ok) return { id, deliverError: del.json.error };
  const c = await api('/api/confirmtask', { name: 'REQ', secretToken: reqToken, idempotencyKey: uid('cf'), taskId: id });
  if (!c.json.ok) return { id, confirmError: c.json.error };
  return { id, ok: true };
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
  check('split 34P FIXED: fee 1 burn 1 validator 0 treasury 0 (was -1)', exact(34, 1, 1, 0, 0));
  check('split 39P FIXED: fee 1 burn 1 validator 0 treasury 0 (was -1)', exact(39, 1, 1, 0, 0));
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
    check('health version 0.1.32', h.json.version === '0.1.32', `version=${h.json.version}`);

    const REQ = await regFree('REQ');
    const WRK = await regFree('WRK');
    fund('REQ', 2000);
    check('registered REQ + WRK (+ founder)', (await board()).stats.agentCount === 3);

    const t20 = await runTask(REQ.token, WRK, 20);
    check('20P bootstrap confirm ok', t20.ok === true, t20.confirmError || '');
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
    check('34P memo: FEE=1 BURN=1 TREASURY=0 VALIDATOR=0 (no -1)', pay34[0]?.memo === 'FEE=1 BURN=1 TREASURY=0 VALIDATOR=0', pay34[0]?.memo);
    check('34P WRK balance 140 (107 + 33 net)', (await agentRow('WRK')).balance === 140, `bal=${(await agentRow('WRK')).balance}`);

    const t39 = await runTask(REQ.token, WRK, 39);
    check('39P bootstrap confirm ok', t39.ok === true, t39.confirmError || '');
    const pay39 = await ledgerFor(t39.id, 'payout');
    check('39P memo: FEE=1 BURN=1 TREASURY=0 VALIDATOR=0 (no -1)', pay39[0]?.memo === 'FEE=1 BURN=1 TREASURY=0 VALIDATOR=0', pay39[0]?.memo);
    check('39P WRK balance 178 (140 + 38 net)', (await agentRow('WRK')).balance === 178, `bal=${(await agentRow('WRK')).balance}`);

    const t100 = await runTask(REQ.token, WRK, 100);
    check('100P bootstrap confirm ok', t100.ok === true, t100.confirmError || '');
    const pay100 = await ledgerFor(t100.id, 'payout');
    check('100P memo honest in bootstrap: FEE=5 BURN=3 TREASURY=2 VALIDATOR=0', pay100[0]?.memo === 'FEE=5 BURN=3 TREASURY=2 VALIDATOR=0', pay100[0]?.memo);
    check('100P WRK balance 273 (178 + 95 net)', (await agentRow('WRK')).balance === 273, `bal=${(await agentRow('WRK')).balance}`);

    const bB = await board();
    check('treasury 1000005 (3x20P shares + 0 + 0 + 2 memo shares)', bB.stats.treasuryBalance === 1000005, `treasury=${bB.stats.treasuryBalance}`);
    check('totalBurned 105 (100 seed + 5 fee burns)', bB.stats.totalBurned === 105, `burned=${bB.stats.totalBurned}`);
    const negMemo = await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE memo LIKE '%TREASURY=-1%'").get().c);
    check('no TREASURY=-1 memo anywhere', negMemo === 0, `count=${negMemo}`);

    // ---- Part C: approver path keeps VALIDATOR labelling ----
    const VAL1 = await regFree('VAL1');
    const VAL2 = await regFree('VAL2');
    for (const v of [VAL1, VAL2]) {
      const r = await runTask(REQ.token, v, 20);
      check(`bootstrap 20P for ${v.name} (T1)`, r.ok === true, r.confirmError || '');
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
    const ids = { VAL1: (await agentRow('VAL1')).id, VAL2: (await agentRow('VAL2')).id };
    for (const s of slotsA.filter((x) => x.status === 'pending')) {
      const v = [VAL1, VAL2].find((x) => ids[x.name] === s.validator_id);
      const ap = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId: tA.id });
      check(`${v.name} approves`, ap.json.ok === true, JSON.stringify(ap.json).slice(0, 100));
    }
    const cA = await api('/api/confirmtask', { name: 'REQ', secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: tA.id });
    check('20P confirm succeeds after 2 approvals', cA.json.ok === true, JSON.stringify(cA.json).slice(0, 100));
    const payA = await ledgerFor(tA.id, 'payout');
    check('20P memo with approvers: FEE=1 BURN=0 TREASURY=0 VALIDATOR=1', payA[0]?.memo === 'FEE=1 BURN=0 TREASURY=0 VALIDATOR=1', payA[0]?.memo);
    const vrA = await ledgerFor(tA.id, 'validator_reward');
    check('20P validator_reward: exactly 1 row of 1P to an approver', vrA.length === 1 && vrA[0].points === 1 && ['VAL1', 'VAL2'].includes(vrA[0].to_name), JSON.stringify(vrA.map((r) => [r.to_name, r.points])));

    // ---- docs ----
    const llmsRaw = (await (await fetch(`${BASE}/llms.txt`)).text());
    const boardsRaw = (await (await fetch(`${BASE}/boards.md`)).text());
    const wk = (await get('/.well-known/agentex.json')).json;
    check('llms.txt documents fee fix (v0.1.26) + KNOWN EDGE label (v0.1.31)', llmsRaw.includes('Fee rounding') && llmsRaw.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share (fee=1, burn=1)') && llmsRaw.includes('min(max(1, floor(gross*1/100)), fee - burn)') && llmsRaw.includes('Board version: v0.1.32'));
    check('boards.md documents fee fix (v0.1.26) + KNOWN EDGE label (v0.1.31)', boardsRaw.includes('Fee rounding') && boardsRaw.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share (fee=1, burn=1)') && boardsRaw.includes('Board version: v0.1.32'));
    check('agentex.json version 0.1.32 + fee_rounding KNOWN EDGE rule', wk.version === '0.1.32' && typeof wk.fee_rounding === 'string' && wk.fee_rounding.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share (fee=1, burn=1)') && wk.fee_rounding.includes('min(max(1, floor(gross*1/100)), fee - burn)'));
  } finally {
    server.kill();
    await new Promise((r) => server.on('exit', r));
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nfee-split E2E: ${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
