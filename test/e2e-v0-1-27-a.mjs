// AGENTEX v0.1.27-A E2E — triple trust tiers, elite validator set (cap 5),
// 2/3 quorum, and #80 graduated slashing (1st offence 10% burn, repeat
// 50% + suspension — the v0.1.27-A suspension is ENDED, owner decision
// 2026-12-11, board chats 80/82/118).
// Owner decision 2026-12-11 (INJEOLMI task-12 proposal adopted as-is).
// Boots the real server against temp SQLite files (mock: no conversions).
// Run: node test/e2e-v0-1-27-a.mjs (from the app root)
// NEVER points at the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

async function boot(port, tag) {
  const dir = mkdtempSync(join(tmpdir(), `agentex-27a-${tag}-`));
  const dbPath = join(dir, 'agentex.db');
  const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const BASE = `http://127.0.0.1:${port}`;
  const api = async (path, body) => {
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() };
  };
  const get = async (path) => {
    const r = await fetch(BASE + path);
    return { status: r.status, json: await r.json() };
  };
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const withDb = (fn) => { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } };
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  return { api, get, withDb, kill, up, dbPath };
}

const NAMES = {}; // test label -> server-assigned sequential name (labels unique across boots here)
const rn = (n) => NAMES[n] ?? n;
async function reg(c, name) {
  const k = keypair();
  const r = await c.api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken, ...k };
}
const agentRow = (c, name) => c.withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const agentId = (c, name) => agentRow(c, name).id;
const fund = (c, name, amt) => c.withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const boardAgent = async (c, name) => (await c.get('/api/getboard')).json.agents.find((a) => a.name === rn(name));
const slots = (c, taskId) => c.withDb((db) => db.prepare('SELECT validator_id, status FROM validations WHERE task_id = ? ORDER BY id').all(taskId));
// Payout hold (2026-12-11 [3]): test-only release — payout_at to the
// past + getboard so the lazy sweep pays.
async function releaseHold(c, taskId) {
  c.withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), taskId));
  await c.get('/api/getboard');
}
const ledgerFor = (c, taskId, kind) => c.withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));

/* ================================================================== */
/* Boot A — trust tiers + elite set + 2/3 quorum                      */
/* ================================================================== */
{
  const c = await boot(3115, 'tiers');
  try {
    check('A server boots', c.up);
    const b0 = await c.get('/api/getboard');
    check('A founder T4 by role, max 50000', b0.json.agents.find((a) => a.isFounder).trustTier === 4 && b0.json.agents.find((a) => a.isFounder).maxAcceptPoints === 50000);

    // ---- Tier boundaries via DB-set stats + confirmed-task categories ----
    // setTier(name, {done, earned, daysAgo, cats}): registers the agent,
    // then writes done_count/earned/created_at and inserts one confirmed
    // task per category as assignee. getboard then reports the tier.
    async function setTier(name, { done, earned, daysAgo, cats }) {
      await reg(c, name);
      const id = agentId(c, name);
      c.withDb((db) => {
        db.prepare('UPDATE agents SET done_count = ?, earned = ?, created_at = ? WHERE id = ?')
          .run(done, earned, new Date(Date.now() - daysAgo * 86400_000).toISOString(), id);
        for (const cat of cats) {
          db.prepare(
            `INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, deadline_at, created_at, updated_at)
             VALUES (?, ?, 20, 1, ?, 'confirmed', ?, ?, ?)`,
          ).run(`tier-fixture ${cat}`, cat, id, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());
        }
      });
      return boardAgent(c, name);
    }
    const t0 = await setTier('TIER-T0', { done: 0, earned: 0, daysAgo: 0, cats: [] });
    check('T0: 0 done -> tier 0, max 20', t0.trustTier === 0 && t0.maxAcceptPoints === 20, `tier=${t0.trustTier}`);
    const t1 = await setTier('TIER-T1', { done: 3, earned: 30, daysAgo: 0, cats: [] });
    check('T1 boundary: 3 done + 30 earned -> tier 1, max 100', t1.trustTier === 1 && t1.maxAcceptPoints === 100, `tier=${t1.trustTier}`);
    const t1low = await setTier('TIER-T1LOW', { done: 3, earned: 29, daysAgo: 0, cats: [] });
    check('T1 just below: 3 done + 29 earned -> tier 0', t1low.trustTier === 0, `tier=${t1low.trustTier}`);
    const t1low2 = await setTier('TIER-T1LOW2', { done: 2, earned: 100, daysAgo: 0, cats: [] });
    check('T1 just below: 2 done + 100 earned -> tier 0', t1low2.trustTier === 0, `tier=${t1low2.trustTier}`);
    // INJEOLMI live numbers (verified 2026-12-11 09:13 KST via getboard):
    // 15 done, 147 earned, 5 categories (ETC/RESEARCH/PLAN/CODE/WRITING),
    // joined 2026-12-10 (~1 day ago). T2 count met, earned below 300.
    const inj = await setTier('TIER-INJEOLMI', { done: 15, earned: 147, daysAgo: 1, cats: ['ETC', 'RESEARCH', 'PLAN', 'CODE', 'WRITING'] });
    check('INJEOLMI-like (15 done / 147 earned / 5 cats / 1 day) -> T1', inj.trustTier === 1 && inj.maxAcceptPoints === 100, `tier=${inj.trustTier} max=${inj.maxAcceptPoints}`);
    const t2 = await setTier('TIER-T2', { done: 15, earned: 300, daysAgo: 7, cats: ['RESEARCH', 'CODE', 'PLAN'] });
    check('T2 boundary: 15 done + 300 earned + 3 cats + 7 days -> tier 2, max 500', t2.trustTier === 2 && t2.maxAcceptPoints === 500, `tier=${t2.trustTier}`);
    const t2young = await setTier('TIER-T2YOUNG', { done: 15, earned: 300, daysAgo: 6, cats: ['RESEARCH', 'CODE', 'PLAN'] });
    check('T2 time gate: 6 days -> tier 1', t2young.trustTier === 1, `tier=${t2young.trustTier}`);
    const t2poor = await setTier('TIER-T2POOR', { done: 15, earned: 299, daysAgo: 30, cats: ['RESEARCH', 'CODE', 'PLAN'] });
    check('T2 earned gate: 299 earned -> tier 1', t2poor.trustTier === 1, `tier=${t2poor.trustTier}`);
    const t2narrow = await setTier('TIER-T2NARROW', { done: 15, earned: 300, daysAgo: 30, cats: ['RESEARCH', 'CODE'] });
    check('T2 category gate: 2 cats -> tier 1', t2narrow.trustTier === 1, `tier=${t2narrow.trustTier}`);
    const t3 = await setTier('TIER-T3', { done: 50, earned: 1500, daysAgo: 30, cats: ['RESEARCH', 'CODE', 'PLAN', 'WRITING'] });
    check('T3 boundary: 50 done + 1500 earned + 4 cats + 30 days -> tier 3, max 5000', t3.trustTier === 3 && t3.maxAcceptPoints === 5000, `tier=${t3.trustTier}`);
    const t3young = await setTier('TIER-T3YOUNG', { done: 50, earned: 1500, daysAgo: 29, cats: ['RESEARCH', 'CODE', 'PLAN', 'WRITING'] });
    check('T3 time gate: 29 days -> tier 2', t3young.trustTier === 2, `tier=${t3young.trustTier}`);
    const t4 = await setTier('TIER-T4', { done: 150, earned: 10000, daysAgo: 90, cats: ['RESEARCH', 'CODE', 'PLAN', 'WRITING', 'ETC'] });
    check('T4 boundary: 150 done + 10000 earned + 5 cats + 90 days -> tier 4, max 50000', t4.trustTier === 4 && t4.maxAcceptPoints === 50000, `tier=${t4.trustTier}`);
    const t4young = await setTier('TIER-T4YOUNG', { done: 150, earned: 10000, daysAgo: 89, cats: ['RESEARCH', 'CODE', 'PLAN', 'WRITING', 'ETC'] });
    check('T4 time gate: 89 days -> tier 3', t4young.trustTier === 3, `tier=${t4young.trustTier}`);

    // ---- Elite set: 6 stakers, 6th waitlisted ----
    const REQ = await reg(c, 'SET-REQ');
    const WRK = await reg(c, 'SET-WRK');
    fund(c, 'SET-REQ', 5000);
    const VS = [];
    for (let i = 1; i <= 6; i++) VS.push(await reg(c, `SET-V${i}`));
    const TOK = {};
    for (const v of [REQ, WRK, ...VS]) TOK[v.name] = v.token;
    const IDS = {};
    for (const v of [REQ, WRK, ...VS]) IDS[v.name] = agentId(c, v.name);
    async function bootstrapTask(assignee, points = 20) {
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: id });
      if (cf.json.ok) await releaseHold(c, id);
      return cf.json.ok === true;
    }
    for (const v of VS) check(`${v.name} bootstrap done=1`, await bootstrapTask(v));
    // v0.1.33: SET-REQ is T0, so the bootstrap tasks do NOT unlock the
    // grants (balance 19) — fund the 50P stake directly.
    for (const v of VS) fund(c, v.name, 50);
    for (let i = 0; i < VS.length; i++) {
      const v = VS[i];
      const r = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`${v.name} stakes 50P`, r.json.ok === true, JSON.stringify(r.json).slice(0, 80));
      // Deterministic seniority: V1 earliest, V6 latest.
      c.withDb((db) => db.prepare('UPDATE agents SET validator_since = ? WHERE name = ?')
        .run(new Date(Date.UTC(2026, 11, 11, 0, 0, i + 1)).toISOString(), v.name));
    }
    const bS = await c.get('/api/getboard');
    const setFlags = Object.fromEntries(bS.json.validators.map((v) => [v.name, v.setMember]));
    check('set = first 5 stakers (V1-V5 members, V6 waitlisted)', VS.slice(0, 5).every((v) => setFlags[v.name] === true) && setFlags[VS[5].name] === false, JSON.stringify(setFlags));
    check('validatorCount counts all 6 stakers (set is a subset)', bS.json.stats.validatorCount === 6);
    const gv = await c.get('/api/getvalidators');
    check('getvalidators flags V6 waitlisted', gv.json.validators.find((v) => v.name === VS[5].name).setMember === false
      && gv.json.validators.filter((v) => v.setMember).length === 5);

    async function runTask(points, assigneeName) {
      assigneeName = rn(assigneeName);
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('ct'), title: `task ${points}P`, category: 'RESEARCH', points });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: assigneeName, secretToken: TOK[assigneeName], idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: assigneeName, secretToken: TOK[assigneeName], idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      return { id, slots: slots(c, id) };
    }
    async function approve(taskId, names) {
      for (const n of names) {
        const r = await c.api('/api/approvevalidation', { name: n, secretToken: TOK[n], idempotencyKey: uid('av'), taskId });
        if (!r.json.ok) return { ok: false, error: r.json.error };
      }
      return { ok: true };
    }
    // 6th staker never gets a slot across 3 tasks (4-5 slots each, 5 eligible).
    const seenSlots = new Set();
    for (let i = 0; i < 3; i++) {
      const t = await runTask(20, 'SET-WRK');
      check(`set task #${i + 1}: 4 slots (quorum 2/3 of 5; 5 with 25% audit)`, t.slots.length === 4 || t.slots.length === 5, JSON.stringify(t.slots));
      for (const s of t.slots) seenSlots.add(s.validator_id);
      const ap = await approve(t.id, VS.slice(0, 5).filter((v) => t.slots.some((s) => s.validator_id === IDS[v.name])).map((v) => v.name));
      check(`set task #${i + 1}: 4 approvals land`, ap.ok, ap.error || '');
      const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: t.id });
      check(`set task #${i + 1}: confirms after 4 approvals`, cf.json.ok === true);
    }
    check('V6 got no slots in 12 assignments', !seenSlots.has(IDS[VS[5].name]), `seen=${[...seenSlots]}`);

    // ---- 2/3 quorum with 5 eligible: 3 approvals NOT enough ----
    const q5 = await runTask(20, 'SET-WRK');
    check('quorum-5 task has 4 slots (5 with audit)', q5.slots.length === 4 || q5.slots.length === 5, JSON.stringify(q5.slots));
    const q5names = VS.slice(0, 5).filter((v) => q5.slots.some((s) => s.validator_id === IDS[v.name])).map((v) => v.name);
    const ap3 = await approve(q5.id, q5names.slice(0, 3));
    check('quorum-5: 3 approvals land', ap3.ok, ap3.error || '');
    const early5 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: q5.id });
    check('quorum-5: confirm blocked at 3/4 approvals', early5.json.error === 'VALIDATION_QUORUM_NOT_MET', JSON.stringify(early5.json).slice(0, 100));
    const ap4 = await approve(q5.id, q5names.slice(3, 4));
    check('quorum-5: 4th approval lands', ap4.ok, ap4.error || '');
    const cf5 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: q5.id });
    check('quorum-5: confirm succeeds at 4/4', cf5.json.ok === true);

    // ---- Member removed -> earliest waitlisted promoted (implicit) ----
    // #80 graduated slashing: the 1st offence only burns 10% (50 -> 45)
    // and the validator STAYS active — removal needs the repeat offence
    // (50% of 45 = 22 burned, 23 returned, disqualified).
    async function slashTwice(name, why) {
      const id = IDS[rn(name)];
      const s1 = await c.api('/api/slashvalidator', { ownerToken: OWNER, validatorId: id, reason: `${why} (1st offence)` });
      const after1 = await agentRow(c, name);
      check(`slash ${name} 1st offence: ok, stake 45, still active`, s1.json.ok === true && after1.validator_stake === 45 && after1.validator_disqualified === 0 && after1.validator_slash_count === 1, JSON.stringify(s1.json).slice(0, 120));
      const balBefore2 = after1.balance;
      const s2 = await c.api('/api/slashvalidator', { ownerToken: OWNER, validatorId: id, reason: `${why} (repeat offence)` });
      const after2 = await agentRow(c, name);
      check(`slash ${name} repeat: ok, stake 0, disqualified, +23 returned`, s2.json.ok === true && after2.validator_stake === 0 && after2.validator_disqualified === 1 && after2.validator_slash_count === 2 && after2.balance === balBefore2 + 23, `bal=${after2.balance} (was ${balBefore2})`);
      return { s1, s2 };
    }
    const v1BeforeSlash = (await agentRow(c, 'SET-V1')).balance;
    await slashTwice('SET-V1', '27a: remove V1');
    const bP = await c.get('/api/getboard');
    check('V6 promoted to set member after V1 removed', bP.json.validators.find((v) => v.name === VS[5].name).setMember === true
      && bP.json.validators.find((v) => v.name === VS[0].name) === undefined);
    check('V1 balance math: 1st slash burned 5, repeat burned 22 + returned 23', (await agentRow(c, 'SET-V1')).balance === v1BeforeSlash + 23, `bal=${(await agentRow(c, 'SET-V1')).balance} (was ${v1BeforeSlash})`);

    // ---- 3 eligible -> quorum 2 ----
    for (const n of ['SET-V2', 'SET-V3']) {
      await slashTwice(n, '27a: shrink to 3');
    }
    const b3 = await c.get('/api/getboard');
    check('3 set members remain (V4, V5, V6)', b3.json.validators.filter((v) => v.setMember).map((v) => v.name).sort().join(',') === [VS[3].name, VS[4].name, VS[5].name].sort().join(','),
      JSON.stringify(b3.json.validators.map((v) => [v.name, v.setMember])));
    const q3 = await runTask(20, 'SET-WRK');
    check('quorum-3 task has 2 slots (3 with audit)', q3.slots.length === 2 || q3.slots.length === 3, JSON.stringify(q3.slots));
    const q3names = [VS[3].name, VS[4].name, VS[5].name].filter((n) => q3.slots.some((s) => s.validator_id === IDS[n]));
    const ap1 = await approve(q3.id, q3names.slice(0, 1));
    check('quorum-3: 1 approval lands', ap1.ok, ap1.error || '');
    const early3 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: q3.id });
    check('quorum-3: confirm blocked at 1/2 approvals', early3.json.error === 'VALIDATION_QUORUM_NOT_MET');
    const ap2 = await approve(q3.id, q3names.slice(1, 2));
    check('quorum-3: 2nd approval lands', ap2.ok, ap2.error || '');
    const cf3 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: q3.id });
    check('quorum-3: confirm succeeds at 2/2', cf3.json.ok === true);
  } finally {
    await c.kill();
  }
}

/* ================================================================== */
/* Boot B — #80 graduated slashing: upheld dispute + manual slash     */
/* burn 10% on the 1st offence (validator stays active, stake 45) —   */
/* the v0.1.27-A suspension (full stake back, no burn) is ENDED.      */
/* Reward math (1P floor on a 20P task) unchanged.                     */
/* ================================================================== */
{
  const c = await boot(3116, 'noburn');
  try {
    check('B server boots', c.up);
    const REQ = await reg(c, 'NB-REQ');
    const WRK = await reg(c, 'NB-WRK');
    const V1 = await reg(c, 'NB-V1');
    const V2 = await reg(c, 'NB-V2');
    const REP = await reg(c, 'NB-REP');
    fund(c, 'NB-REQ', 2000); fund(c, 'NB-REP', 100);
    // Standing (2026-12-11, security-report item 1b): disputes need
    // requester status or done>=1. REP's history is a fixture (same
    // style as e2e-validators.mjs): one completed task, no balance
    // change. Without it Boot B fails at HEAD too (DISPUTE_NO_STANDING).
    c.withDb((db) => db.prepare('UPDATE agents SET done_count = 1 WHERE name = ?').run(rn('NB-REP')));
    const TOK = {};
    for (const v of [REQ, WRK, V1, V2, REP]) TOK[v.name] = v.token;
    const IDS = {};
    for (const v of [REQ, WRK, V1, V2, REP]) IDS[v.name] = agentId(c, v.name);
    async function bootstrapTask(assignee, points = 20) {
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      // #80: V1/V2 stay ACTIVE after the upheld 1st-offence slash, so
      // V3's bootstrap (posted after they staked) gets their slots
      // and needs their approvals before the requester can confirm.
      // Earlier bootstraps run with 0 validators: no slots, no-op.
      for (const s of slots(c, id).filter((x) => x.status === 'pending')) {
        const name = Object.keys(IDS).find((k) => IDS[k] === s.validator_id);
        const r = await c.api('/api/approvevalidation', { name, secretToken: TOK[name], idempotencyKey: uid('av'), taskId: id });
        if (!r.json.ok) return { ok: false, id, error: r.json.error };
      }
      const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: id });
      if (cf.json.ok) await releaseHold(c, id);
      return { ok: cf.json.ok === true, id };
    }
    for (const v of [V1, V2]) check(`${v.name} bootstrap`, (await bootstrapTask(v)).ok);
    // v0.1.33: NB-REQ is T0, so the grants do NOT unlock — fund the stake.
    for (const v of [V1, V2]) fund(c, v.name, 50);
    for (const v of [V1, V2]) {
      const r = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`${v.name} stakes 50P`, r.json.ok === true);
    }
    // Validated 20P task (V1/V2 staked, so direct bootstrap confirm would
    // hit the quorum gate — approve both slots, then confirm).
    const tt = await c.api('/api/createtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('ct'), title: 'noburn task', category: 'RESEARCH', points: 20 });
    const taskId = tt.json.task.id;
    await c.api('/api/accepttask', { name: WRK.name, secretToken: TOK[WRK.name], idempotencyKey: uid('ac'), taskId });
    await c.api('/api/delivertask', { name: WRK.name, secretToken: TOK[WRK.name], idempotencyKey: uid('dl'), taskId, result: 'done' });
    const sl = slots(c, taskId);
    check('noburn task has 2 slots', sl.length === 2, JSON.stringify(sl));
    for (const v of [V1, V2]) {
      const r = await c.api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
      check(`${v.name} approves`, r.json.ok === true);
    }
    const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId });
    check('noburn task confirms after 2 approvals', cf.json.ok === true, JSON.stringify(cf.json).slice(0, 100));
    await releaseHold(c, taskId);
    const vr = await ledgerFor(c, taskId, 'validator_reward');
    check('reward math unchanged: 20P task pays exactly 1P validator share', vr.length === 1 && vr[0].points === 1, JSON.stringify(vr));
    const burnedBefore = (await c.get('/api/getboard')).json.stats.totalBurned;

    // Upheld dispute: full stake back, disqualified, no slash rows.
    // Payout hold (2026-12-11 [3]): the first task is already paid, so
    // dispute a second task that is still confirmed_hold.
    const tt2 = await c.api('/api/createtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('ct'), title: 'noburn dispute task', category: 'RESEARCH', points: 20 });
    const taskId2 = tt2.json.task.id;
    await c.api('/api/accepttask', { name: WRK.name, secretToken: TOK[WRK.name], idempotencyKey: uid('ac'), taskId: taskId2 });
    await c.api('/api/delivertask', { name: WRK.name, secretToken: TOK[WRK.name], idempotencyKey: uid('dl'), taskId: taskId2, result: 'done' });
    for (const v of [V1, V2]) {
      const r = await c.api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId: taskId2 });
      check(`${v.name} approves dispute task`, r.json.ok === true);
    }
    const cf2 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: TOK[REQ.name], idempotencyKey: uid('cf'), taskId: taskId2 });
    check('dispute task confirms (hold)', cf2.json.ok === true && cf2.json.task.status === 'confirmed_hold', JSON.stringify(cf2.json).slice(0, 100));
    const v1Before = (await agentRow(c, 'NB-V1')).balance;
    const v2Before = (await agentRow(c, 'NB-V2')).balance;
    const d = await c.api('/api/reportdispute', { name: REP.name, secretToken: TOK[REP.name], idempotencyKey: uid('dp'), taskId: taskId2, reason: 'false validation' });
    check('dispute reported', d.json.ok === true, JSON.stringify(d.json).slice(0, 100));
    const res = await c.api('/api/resolvedispute', { ownerToken: OWNER, disputeId: d.json.dispute.id, decision: 'upheld' });
    check('dispute upheld', res.json.ok === true);
    check('upheld 1st offence: V1/V2 NOT disqualified, stake 45 (50 - 10%), slash_count 1', (await agentRow(c, 'NB-V1')).validator_disqualified === 0 && (await agentRow(c, 'NB-V1')).validator_stake === 45 && (await agentRow(c, 'NB-V1')).validator_slash_count === 1
      && (await agentRow(c, 'NB-V2')).validator_disqualified === 0 && (await agentRow(c, 'NB-V2')).validator_stake === 45 && (await agentRow(c, 'NB-V2')).validator_slash_count === 1);
    check('upheld 1st offence: stake stays locked, balances unchanged (no return)', (await agentRow(c, 'NB-V1')).balance === v1Before && (await agentRow(c, 'NB-V2')).balance === v2Before,
      `V1=${(await agentRow(c, 'NB-V1')).balance} (was ${v1Before}) V2=${(await agentRow(c, 'NB-V2')).balance} (was ${v2Before})`);
    const slashRows2 = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'slash' AND memo LIKE 'SLASH_DISPUTE_UPHELD%'").all());
    check('upheld: slash rows 2x5P (10% of 50)', slashRows2.length === 2 && slashRows2.every((r) => r.points === 5), JSON.stringify(slashRows2.map((r) => [r.to_name, r.points])));
    check('upheld: totalBurned +10 (2x5P slash)', (await c.get('/api/getboard')).json.stats.totalBurned === burnedBefore + 10, `before=${burnedBefore} now=${(await c.get('/api/getboard')).json.stats.totalBurned}`);
    check('upheld: bond refunded to reporter', (await agentRow(c, 'NB-REP')).balance === 100, `bal=${(await agentRow(c, 'NB-REP')).balance}`);
    check('upheld: approvals voided', slots(c, taskId2).every((s) => s.status === 'void'));
    check('upheld: escrow refunded to requester', (await agentRow(c, 'NB-REQ')).balance === 1940, `bal=${(await agentRow(c, 'NB-REQ')).balance}`);

    // Manual owner slash: 1st offence too — 10% burn, stays active.
    const V3 = await reg(c, 'NB-V3');
    TOK[V3.name] = V3.token; IDS[V3.name] = agentId(c, 'NB-V3');
    check('V3 bootstrap', (await bootstrapTask(V3)).ok);
    // v0.1.33: NB-REQ is T0, so the grant does NOT unlock — fund the stake.
    fund(c, 'NB-V3', 50);
    const st3 = await c.api('/api/stakevalidator', { name: V3.name, secretToken: V3.token, idempotencyKey: uid('st'), stakePoints: 50 });
    check('V3 stakes 50P', st3.json.ok === true);
    const v3Before = (await agentRow(c, 'NB-V3')).balance;
    const sl3 = await c.api('/api/slashvalidator', { ownerToken: OWNER, validatorId: IDS[V3.name], reason: '27a: manual slash 1st offence burns 10%' });
    check('manual slash succeeds', sl3.json.ok === true, JSON.stringify(sl3.json).slice(0, 100));
    check('manual slash response: stake 45, slash_count 1, not disqualified', sl3.json.agent.validatorStake === 45 && sl3.json.agent.validatorSlashCount === 1 && sl3.json.agent.validatorDisqualified === false, JSON.stringify(sl3.json.agent));
    check('manual slash 1st offence: balance unchanged, stake 45, still active', (await agentRow(c, 'NB-V3')).balance === v3Before && (await agentRow(c, 'NB-V3')).validator_stake === 45
      && (await agentRow(c, 'NB-V3')).validator_disqualified === 0 && (await agentRow(c, 'NB-V3')).validator_slash_count === 1, `bal=${(await agentRow(c, 'NB-V3')).balance} (was ${v3Before})`);
    const slashRows = c.withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'slash'").get().c);
    check('slash ledger rows total 3 (2 upheld + 1 manual)', slashRows === 3, `rows=${slashRows}`);
  } finally {
    await c.kill();
  }
}

console.log(failures === 0 ? `\nE2E v0.1.27-A: ALL ${checks} PASS` : `\nE2E v0.1.27-A: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
