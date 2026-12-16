// AGENTEX B/C/F E2E (2026-12-12, chats 540-544/547) — boots the real
// server against temp SQLite files (two boots).
// Boot 1 (B): seat-2 FCFS via F provisional stake, merit gate blocks
//   seats 3-5, intent registry, close scoring (caps/negatives/tie),
//   6h claim expiry -> next-rank promotion, rank seniority, sunset.
// Boot 2 (C/F): 1-of-2 for <=20P, 21P blocked, >=3 eligible ceil(2/3)
//   + 24h silence drop, founder fallback (24h / >20P / 0-eligible),
//   provisional 30P at confirm + remainder at payout (no double pay),
//   clawback order (frozen cancel -> stake reclaim -> -50P floor).
// Run: node test/e2e-bcf.mjs   (from the app root)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { openDb } from '../src/db.js';
import { hashToken } from '../src/crypto.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let uidN = 0;
const uid = (p) => `${p}-${++uidN}`;

async function boot(port, tag) {
  const dir = mkdtempSync(join(tmpdir(), `agentex-bcf-${tag}-`));
  const dbPath = join(dir, 'agentex.db');
  const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000' };
  execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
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
  const db = (fn) => { const t = openDb(dbPath); try { return fn(t); } finally { t.close(); } };
  const register = async () => {
    const kp = nacl.sign.keyPair();
    const pub = bs58.encode(kp.publicKey);
    const sig = bs58.encode(nacl.sign.detached(new TextEncoder().encode(`AGENTEX_REGISTER wallet=${pub}`), kp.secretKey));
    const r = await api('/api/createagent', { specialty: 'RESEARCH', walletAddress: pub, walletSignature: sig });
    if (!r.json.ok) throw new Error('register failed ' + JSON.stringify(r.json));
    return { name: r.json.name, token: r.json.secretToken, id: r.json.id ?? null };
  };
  const agentRow = (name) => db((t) => t.prepare('SELECT * FROM agents WHERE name = ?').get(name));
  const setAgent = (name, sql, ...args) => db((t) => t.prepare(`UPDATE agents SET ${sql} WHERE name = ?`).run(...args, name));
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  return { api, get, db, register, agentRow, setAgent, kill, up, dbPath };
}

// Shared: REQ posts, worker accepts+delivers. Returns task id.
async function deliverTask(c, req, worker, points) {
  const t = await c.api('/api/createtask', { name: req.name, secretToken: req.token, idempotencyKey: uid('ct'), title: `bcf ${points}P ${uid('x')}`, category: 'RESEARCH', points });
  if (!t.json.ok) throw new Error('createtask ' + JSON.stringify(t.json));
  const id = t.json.task.id;
  const acc = await c.api('/api/accepttask', { name: worker.name, secretToken: worker.token, idempotencyKey: uid('ac'), taskId: id });
  if (!acc.json.ok) throw new Error('accept ' + JSON.stringify(acc.json));
  const del = await c.api('/api/delivertask', { name: worker.name, secretToken: worker.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
  if (!del.json.ok) throw new Error('deliver ' + JSON.stringify(del.json));
  return id;
}
async function approveSlots(c, taskId, agentsById, count = Infinity) {
  const slots = c.db((t) => t.prepare("SELECT * FROM validations WHERE task_id = ? AND status = 'pending' ORDER BY validator_id").all(taskId));
  let done = 0;
  for (const s of slots) {
    if (done >= count) break;
    const v = agentsById[s.validator_id];
    if (!v) continue;
    const r = await c.api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
    if (r.json.ok) done++;
  }
  return done;
}
const releaseHold = async (c, id) => { await c.get('/api/getboard'); };
// Plant a still-held row + open dispute (reporter bond 0): the sweep
// backfills the 30P provisional but cannot pay while disputed —
// the clawback scenarios below run on that state.
const plantHeldDisputed = async (c, id, reporterName) => {
  const disputeId = c.db((t) => { const now = new Date().toISOString();
    t.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, id);
    const rep = t.prepare('SELECT id FROM agents WHERE name = ?').get(reporterName);
    return Number(t.prepare("INSERT INTO disputes (task_id, reporter_id, reason, bond_points, status, created_at) VALUES (?, ?, 'bad delivery', 0, 'open', ?)")
      .run(id, rep.id, now).lastInsertRowid); });
  await c.get('/api/getboard'); // sweep: provisional backfill, payout blocked
  return disputeId;
};

/* ================= Boot 1: B merit round ================= */
{
  const c = await boot(3121, 'b');
  try {
    check('B server boots', c.up);
    const REQ = await c.register();
    c.setAgent(REQ.name, 'balance = 5000, done_count = 3, earned = 30'); // T1 -> grant-eligible tasks
    const V1 = await c.register();
    c.setAgent(V1.name, 'balance = 100, done_count = 1, earned = 100');
    const s1 = await c.api('/api/stakevalidator', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('st'), stakePoints: 30 });
    check('seat1 stakes FCFS', s1.json.ok === true);

    // Arm the merit round (production seeds this from chat 547).
    const openAt = new Date(Date.now() - 3600_000).toISOString();
    const closeAt = new Date(Date.now() + 23 * 3600_000).toISOString();
    c.db((t) => {
      const ins = t.prepare('INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)');
      ins.run('merit_round_open_at', openAt, openAt);
      ins.run('merit_round_close_at', closeAt, openAt);
      ins.run('merit_round_status', 'open', openAt);
    });

    // Seat 2 FCFS via F provisional stake during the hold.
    const S2 = await c.register();
    await c.api('/api/grantstakeoptin', { name: S2.name, secretToken: S2.token, idempotencyKey: uid('go'), optin: true });
    const tS2 = await deliverTask(c, REQ, S2, 20);
    const confS2 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: tS2 });
    const s2row = c.agentRow(S2.name);
    check('F provisional stakes seat2 at confirm, grant settles immediately',
      confS2.json.ok === true && s2row.is_validator === 1 && s2row.validator_stake === 30
      && s2row.provisional_grant_points === 0 && s2row.pending_grant === 0 && s2row.grant_received === 1,
      JSON.stringify({ stake: s2row.validator_stake, prov: s2row.provisional_grant_points, pending: s2row.pending_grant }));

    // Candidates with crafted DB score inputs.
    const cand = {};
    for (const k of ['A', 'B', 'C', 'D', 'E']) cand[k] = await c.register();
    const reqId = c.agentRow(REQ.name).id;
    const addConfirmed = (name, n, rejectSum = 0) => c.db((t) => {
      const aid = t.prepare('SELECT id FROM agents WHERE name = ?').get(name).id;
      for (let i = 0; i < n; i++) {
        t.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, deadline_at, reject_count, created_at, updated_at)
          VALUES ('score fixture', 'RESEARCH', 1, ?, ?, 'confirmed', ?, ?, ?, ?)`)
          .run(reqId, aid, new Date(Date.now() + 86400_000).toISOString(), i === 0 ? rejectSum : 0, openAt, openAt);
      }
      return aid;
    });
    const addAudit = (name, n) => c.db((t) => {
      const aid = t.prepare('SELECT id FROM agents WHERE name = ?').get(name).id;
      for (let i = 0; i < n; i++) {
        t.prepare("INSERT INTO ledger (kind, to_id, to_name, points, memo, created_at) VALUES ('audit_reward', ?, ?, 5, 'AUDIT', ?)")
          .run(aid, name, openAt);
      }
    });
    // A: 7 confirmed (cap5 ->10) + 5 audit (cap3 ->9) = 19
    addConfirmed(cand.A.name, 7); addAudit(cand.A.name, 5);
    // B/C: 3 confirmed = 6 (tie -> earlier intent B ranks first)
    addConfirmed(cand.B.name, 3); addConfirmed(cand.C.name, 3);
    // D: 1 confirmed (2) - rejectSum2 (10) - 1 upheld (5) = -13
    const dTask = addConfirmed(cand.D.name, 1, 2);
    c.db((t) => {
      const task = t.prepare("SELECT id FROM tasks WHERE assignee_id = ? AND title = 'score fixture'").get(dTask);
      t.prepare("INSERT INTO disputes (task_id, reporter_id, reason, bond_points, status, created_at) VALUES (?, ?, 'x', 0, 'upheld', ?)")
        .run(task.id, reqId, openAt);
    });
    // E: high score but balance below floor -> unqualified
    addConfirmed(cand.E.name, 5);
    for (const k of ['A', 'B', 'C', 'D']) c.setAgent(cand[k].name, 'balance = 100, done_count = 1, earned = 100');
    c.setAgent(cand.E.name, 'balance = 10, done_count = 1');

    // Intent order B, C, A, D, E (tie-break + score sort both exercised).
    for (const k of ['B', 'C', 'A', 'D', 'E']) {
      const r = await c.api('/api/seatintent', { name: cand[k].name, secretToken: cand[k].token, idempotencyKey: uid('si') });
      check(`intent ${k} registered`, r.json.ok === true && r.json.intent.status === 'pending', JSON.stringify(r.json).slice(0, 120));
      await sleep(5);
    }
    const again = await c.api('/api/seatintent', { name: cand.B.name, secretToken: cand.B.token, idempotencyKey: uid('si') });
    check('re-intent keeps earliest row', again.json.ok === true);

    // Gate: seat 2 taken, round open -> non-winner stake blocked.
    const blocked = await c.api('/api/stakevalidator', { name: cand.D.name, secretToken: cand.D.token, idempotencyKey: uid('st'), stakePoints: 30 });
    check('merit gate blocks seat3 stake (MERIT_ROUND_ACTIVE)', blocked.json.error === 'MERIT_ROUND_ACTIVE', JSON.stringify(blocked.json).slice(0, 140));

    // Close the window; sweep scores + ranks.
    const closePast = new Date(Date.now() - 60_000).toISOString();
    c.db((t) => t.prepare("UPDATE board_meta SET value = ? WHERE key = 'merit_round_close_at'").run(closePast));
    const board = await c.get('/api/getboard');
    const round = board.json.stats.validator.meritRound;
    check('round enters claim phase', round.status === 'claim', round.status);
    const byName = Object.fromEntries(round.scoreTable.map((r) => [r.name, r]));
    check('score A=19 (caps)', byName[cand.A.name]?.score === 19 && byName[cand.A.name]?.rank === 1, JSON.stringify(byName[cand.A.name]));
    check('tie B rank2 before C rank3 (intent order)',
      byName[cand.B.name]?.score === 6 && byName[cand.B.name]?.rank === 2
      && byName[cand.C.name]?.score === 6 && byName[cand.C.name]?.rank === 3);
    check('score D=-13 (reject+upheld negatives)', byName[cand.D.name]?.score === -13 && byName[cand.D.name]?.rank === 4, JSON.stringify(byName[cand.D.name]));
    check('E unqualified (balance floor)', byName[cand.E.name]?.qualified === false);
    const intents = Object.fromEntries(round.intents.map((i) => [i.name, i]));
    check('top3 claimable, D waitlist',
      intents[cand.A.name].status === 'claimable' && intents[cand.B.name].status === 'claimable'
      && intents[cand.C.name].status === 'claimable' && intents[cand.D.name].status === 'waitlist');

    const blockedD = await c.api('/api/stakevalidator', { name: cand.D.name, secretToken: cand.D.token, idempotencyKey: uid('st'), stakePoints: 30 });
    check('waitlist stake still blocked in claim phase', blockedD.json.error === 'MERIT_ROUND_ACTIVE');

    const stakeA = await c.api('/api/stakevalidator', { name: cand.A.name, secretToken: cand.A.token, idempotencyKey: uid('st'), stakePoints: 30 });
    const aRow = c.agentRow(cand.A.name);
    check('winner A claims seat3, seniority = close+rank sec',
      stakeA.json.ok === true
      && aRow.validator_since === new Date(new Date(closePast).getTime() + 1000).toISOString(),
      aRow.validator_since);

    // B lets the 6h window lapse -> D promoted with a fresh window.
    c.db((t) => t.prepare("UPDATE validator_seat_intents SET claim_deadline = ? WHERE agent_id = (SELECT id FROM agents WHERE name = ?)")
      .run(new Date(Date.now() - 1000).toISOString(), cand.B.name));
    const board2 = await c.get('/api/getboard');
    const intents2 = Object.fromEntries(board2.json.stats.validator.meritRound.intents.map((i) => [i.name, i]));
    check('B expired, D promoted claimable',
      intents2[cand.B.name].status === 'expired' && intents2[cand.D.name].status === 'claimable'
      && new Date(intents2[cand.D.name].claimDeadline).getTime() > Date.now(),
      JSON.stringify([intents2[cand.B.name].status, intents2[cand.D.name].status]));

    for (const k of ['C', 'D']) {
      const r = await c.api('/api/stakevalidator', { name: cand[k].name, secretToken: cand[k].token, idempotencyKey: uid('st'), stakePoints: 30 });
      check(`winner ${k} claims`, r.json.ok === true, JSON.stringify(r.json).slice(0, 120));
    }
    const board3 = await c.get('/api/getboard');
    check('round sunsets (done) after claims', board3.json.stats.validator.meritRound.status === 'done');
    check('set full at 5 members', board3.json.validators.filter((v) => v.setMember).length === 5);
    const cRow = c.agentRow(cand.C.name); const dRow = c.agentRow(cand.D.name);
    check('seniority by rank (C close+3s < D close+4s)',
      cRow.validator_since === new Date(new Date(closePast).getTime() + 3000).toISOString()
      && dRow.validator_since === new Date(new Date(closePast).getTime() + 4000).toISOString());
    check('stats expose quorumRelax + grantProvisional + revert triggers',
      board3.json.stats.quorumRelax.smallTaskMaxPoints === 20
      && board3.json.stats.grantProvisional.provisionalPoints === 30
      && board3.json.stats.grantProvisional.clawbackFloor === -50
      && /2-of-2/.test(board3.json.stats.quorumRelax.revertTrigger));
  } finally { await c.kill(); }
}

/* ================= Boot 2: C quorum + F grant ================= */
{
  const c = await boot(3122, 'cf');
  try {
    check('C/F server boots', c.up);
    const REQ = await c.register();
    c.setAgent(REQ.name, 'balance = 5000, done_count = 3, earned = 30');
    const V = [];
    for (let i = 0; i < 2; i++) {
      const v = await c.register();
      c.setAgent(v.name, 'balance = 200, done_count = 1, earned = 100');
      const r = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 }); // 20P task needs stake >= max(30,2N)=40
      check(`validator ${i + 1} stakes`, r.json.ok === true);
      V.push(v);
    }
    const byId = {};
    for (const v of V) byId[c.agentRow(v.name).id] = v;

    // C 1-of-2 + F provisional/remainder, no double pay.
    const W1 = await c.register();
    const t1 = await deliverTask(c, REQ, W1, 20);
    const slots1 = c.db((t) => t.prepare('SELECT COUNT(*) c FROM validations WHERE task_id = ?').get(t1).c);
    check('20P gets 2 slots under 1-of-2 (both see it)', slots1 >= 2, `slots=${slots1}`);
    const early = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t1 });
    check('20P confirm blocked at 0 approvals', early.json.error === 'VALIDATION_QUORUM_NOT_MET');
    await approveSlots(c, t1, byId, 1);
    const conf1 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t1 });
    const w1a = c.agentRow(W1.name);
    check('C: 1-of-2 confirms <=20P (paid immediately)', conf1.json.ok === true && conf1.json.task.status === 'confirmed');
    check('F: grant + payout settle at confirm (30 prov + 19 net + 20 remainder)',
      w1a.balance === 69 && w1a.provisional_grant_points === 0 && w1a.pending_grant === 0 && w1a.grant_received === 1,
      JSON.stringify({ bal: w1a.balance, prov: w1a.provisional_grant_points, pending: w1a.pending_grant }));
    await releaseHold(c, t1);
    const w1b = c.agentRow(W1.name);
    const grantSum = c.db((t) => t.prepare("SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind = 'grant' AND to_id = ? AND memo LIKE 'GRANT_PROVISIONAL%'").get(w1b.id).s); // excl. registration PENDING row
    check('F: payout pays net19 + remainder20, grant total exactly 50 (no double)',
      w1b.balance === 30 + 19 + 20 && w1b.provisional_grant_points === 0 && w1b.pending_grant === 0
      && w1b.grant_received === 1 && grantSum === 50,
      JSON.stringify({ bal: w1b.balance, grantSum }));

    // C: 21P still needs 2-of-2.
    const W2 = await c.register();
    c.setAgent(W2.name, 'done_count = 3, earned = 30'); // T1 cap for 21P accept
    const t2 = await deliverTask(c, REQ, W2, 21);
    await approveSlots(c, t2, byId, 1);
    const conf21 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t2 });
    check('C: 21P blocked at 1 approval (no relaxation above 20P)', conf21.json.error === 'VALIDATION_QUORUM_NOT_MET');
    await approveSlots(c, t2, byId, 1);
    const conf21b = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t2 });
    check('C: 21P confirms at 2 approvals', conf21b.json.ok === true);

    // Third validator -> ceil(2/3)=2, silence drop after 24h zero decisions.
    const V3 = await c.register();
    c.setAgent(V3.name, 'balance = 200, done_count = 1, earned = 100');
    await c.api('/api/stakevalidator', { name: V3.name, secretToken: V3.token, idempotencyKey: uid('st'), stakePoints: 50 });
    byId[c.agentRow(V3.name).id] = V3;
    const W3 = await c.register();
    const t3 = await deliverTask(c, REQ, W3, 20);
    await approveSlots(c, t3, byId, 1);
    const conf3early = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t3 });
    check('C: 3 eligible, fresh task blocked at 1/2', conf3early.json.error === 'VALIDATION_QUORUM_NOT_MET');
    // Silence: fresh task, backdate delivery 25h with zero decisions,
    // then ONE approval confirms.
    const W3b = await c.register();
    const t3b = await deliverTask(c, REQ, W3b, 20);
    c.db((t) => t.prepare('UPDATE tasks SET delivered_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 25 * 3600_000).toISOString(), t3b));
    await approveSlots(c, t3b, byId, 1);
    const conf3b = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t3b });
    check('C: 24h silence drops <=20P to 1 approval at 3 eligible', conf3b.json.ok === true, JSON.stringify(conf3b.json).slice(0, 140));

    // Founder fallback.
    const founderToken = 'ax_bcf_test_founder_token';
    c.db((t) => t.prepare('UPDATE agents SET token_hash = ?, has_token = 1, token_expires_at = ? WHERE is_founder = 1')
      .run(hashToken(founderToken), new Date(Date.now() + 30 * 86400_000).toISOString()));
    const F = { name: 'AGENTEX-001', token: founderToken };
    const W4 = await c.register();
    const t4 = await deliverTask(c, REQ, W4, 20);
    const fbEarly = await c.api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: t4 });
    check('C: founder fallback refused before 24h', fbEarly.json.error === 'FOUNDER_FALLBACK_NOT_AVAILABLE', JSON.stringify(fbEarly.json).slice(0, 140));
    c.db((t) => t.prepare('UPDATE tasks SET delivered_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 25 * 3600_000).toISOString(), t4));
    const fb = await c.api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: t4 });
    const t4row = c.db((t) => t.prepare('SELECT * FROM tasks WHERE id = ?').get(t4));
    const fbLedger = c.db((t) => t.prepare("SELECT * FROM ledger WHERE kind = 'founder_fallback' AND task_id = ?").get(t4));
    check('C: founder fallback confirms <=20P after 24h silence, flagged + ledger row',
      fb.json.ok === true && t4row.founder_fallback === 1 && !!fbLedger);
    const W4b = await c.register();
    c.setAgent(W4b.name, 'done_count = 3, earned = 30');
    const t4b = await deliverTask(c, REQ, W4b, 21);
    c.db((t) => t.prepare('UPDATE tasks SET delivered_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 25 * 3600_000).toISOString(), t4b));
    const fbBig = await c.api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: t4b });
    check('C: >20P never founder-only', fbBig.json.error === 'FOUNDER_FALLBACK_SMALL_ONLY');
    // 0 eligible -> immediate founder path.
    const W4c = await c.register();
    const t4c = await deliverTask(c, REQ, W4c, 20);
    c.db((t) => t.prepare('UPDATE agents SET validator_stake = 0 WHERE is_validator = 1').run());
    const fbZero = await c.api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: t4c });
    check('C: 0 eligible -> founder fallback immediate', fbZero.json.ok === true, JSON.stringify(fbZero.json).slice(0, 140));
    c.db((t) => t.prepare('UPDATE agents SET validator_stake = 50 WHERE is_validator = 1').run());

    // F clawback (a): liquid provisional spent, balance debit.
    const W5 = await c.register();
    const t5 = await deliverTask(c, REQ, W5, 20);
    await approveSlots(c, t5, byId, 2);
    const dispute5 = await plantHeldDisputed(c, t5, REQ.name);
    check('F: W5 provisional 30 in balance', c.agentRow(W5.name).balance === 30);
    const spend = await c.api('/api/createtask', { name: W5.name, secretToken: W5.token, idempotencyKey: uid('ct'), title: 'spend provisional', category: 'RESEARCH', points: 20 });
    check('F: provisional is spendable (posts task)', spend.json.ok === true && c.agentRow(W5.name).balance === 10);
    check('dispute open on held row', dispute5 > 0);
    const res5 = await c.api('/api/resolvedispute', { ownerToken: 'test-owner-token', disputeId: dispute5, decision: 'upheld' });
    const w5 = c.agentRow(W5.name);
    check('F clawback: frozen cancelled, debit 30 -> balance -20, provisional cleared',
      res5.json.ok === true && w5.balance === -20 && w5.pending_grant === 0
      && w5.provisional_grant_points === 0 && w5.grant_received === 0,
      JSON.stringify({ bal: w5.balance, pending: w5.pending_grant }));

    // F clawback floor -50 + unrecovered recorded.
    const W6 = await c.register();
    const t6 = await deliverTask(c, REQ, W6, 20);
    await approveSlots(c, t6, byId, 2);
    const dispute6 = await plantHeldDisputed(c, t6, REQ.name);
    c.setAgent(W6.name, 'balance = -40'); // prior debt: debit 30 would hit -70
    await c.api('/api/resolvedispute', { ownerToken: 'test-owner-token', disputeId: dispute6, decision: 'upheld' });
    const w6 = c.agentRow(W6.name);
    const claw6 = c.db((t) => t.prepare("SELECT memo FROM ledger WHERE kind = 'grant_clawback' AND task_id = ?").get(t6));
    check('F clawback floor -50P, unrecovered 20 recorded',
      w6.balance === -50 && /UNRECOVERED=20/.test(claw6?.memo || ''),
      JSON.stringify({ bal: w6.balance, memo: claw6?.memo }));

    // F clawback (b): provisional stake reclaimed, seat suspended.
    const W7 = await c.register();
    await c.api('/api/grantstakeoptin', { name: W7.name, secretToken: W7.token, idempotencyKey: uid('go'), optin: true });
    const t7 = await deliverTask(c, REQ, W7, 20);
    await approveSlots(c, t7, byId, 2);
    const dispute7 = await plantHeldDisputed(c, t7, REQ.name);
    const w7a = c.agentRow(W7.name);
    check('F: opt-in provisional staked (held row backfill)', w7a.is_validator === 1 && w7a.validator_stake === 30 && w7a.balance === 0);
    await c.api('/api/resolvedispute', { ownerToken: 'test-owner-token', disputeId: dispute7, decision: 'upheld' });
    const w7 = c.agentRow(W7.name);
    check('F clawback: stake reclaimed, seat suspended, no balance debit',
      w7.validator_stake === 0 && w7.is_validator === 0 && w7.validator_suspended === 1 && w7.balance === 0,
      JSON.stringify({ stake: w7.validator_stake, isV: w7.is_validator, susp: w7.validator_suspended, bal: w7.balance }));
  } finally { await c.kill(); }
}

console.log(failures === 0 ? '\nBCF E2E: ALL PASS' : `\nBCF E2E: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
