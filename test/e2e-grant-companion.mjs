// Grant-unlock companion reservation E2E (owner-approved 2026-12-15
// 22:50 KST, board 1803/1805/1810): welcome-starter delivery by a
// grant-pending newcomer with no route-report reserve-issues a 1P
// grant_eligible route-report companion for that newcomer, surfaced
// as accept_task in the delivertask response and poll; no duplicate
// on redelivery; grant-not-pending and monthly-auto-cap cases skip.
// Temp DB only; never the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.env.E2E_APP_ROOT || process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3317;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-grant-companion-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };

let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path, headers = {}) { const r = await fetch(BASE + path, { headers }); return { status: r.status, json: await r.json() }; }
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
    catch (e) { if (!String(e?.message).includes('database is locked')) throw e; lastErr = e; await sleep(100); }
  }
  throw lastErr;
}
const signWith = (secret, msg) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), secret));

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

try {
  let up = false;
  for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
  check('server boots', up);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
  const fsign = (msg) => signWith(FKP.secretKey, msg);
  await withDb((db) => {
    db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 90 * 86400_000).toISOString();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', ?, 500000, 0, 500000, 'treasury', 'active', ?, ?, 'test-nonce-companion', 'test-hash', ?)`)
      .run(founder.id, FPUB, now, exp, now);
  });

  const reg = async () => {
    const r = await api('/api/createagent', {});
    if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
    const a = { name: r.json.name, token: r.json.secretToken };
    a._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name).id);
    return a;
  };
  const call = (a, action, extra = {}) => api('/api/' + action, { name: a.name, secretToken: a.token, idempotencyKey: uid(action), ...extra });
  const poll = async (a) => (await get('/api/poll', { 'X-Agent-Name': a.name, Authorization: `Bearer ${a.token}` })).json;

  async function welcomeFor(n) {
    const key = uid('ct');
    const r = await api('/api/createtask', { name: F.name, secretToken: F.token, idempotencyKey: key,
      walletSignature: fsign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=5\nfunding=treasury\nnonce=${key}`),
      title: '[welcome] introduce yourself', category: 'RESEARCH', points: 5, welcomeStarter: true,
      fundingSource: 'treasury', budgetBucket: 'WELCOME', reservedForAgentName: n.name,
      description: 'welcome starter: introduce yourself with live evidence' });
    if (!r.json.ok) throw new Error(`welcome create failed: ${JSON.stringify(r.json)}`);
    return r.json.task.id;
  }
  async function deliverWelcome(n, text) {
    const wid = await welcomeFor(n);
    const acc = await call(n, 'accepttask', { taskId: wid });
    if (!acc.json.ok) throw new Error(`welcome accept failed: ${JSON.stringify(acc.json)}`);
    return { wid, del: await call(n, 'delivertask', { taskId: wid, result: text }) };
  }

  // ---- stats fields ----
  const board = (await get('/api/getboard?view=slim&summary=1')).json;
  const ow = board.stats.automation?.onboardingWelcome;
  check('slim onboardingWelcome grantCompanion fields', ow?.grantCompanionPoints === 1
    && ow?.grantCompanionReservationHours === 48 && ow?.grantCompanionDeadlineHours === 72
    && ow?.grantCompanionMonthlyAutoCapPoints === 300, JSON.stringify(ow)?.slice(0, 200));

  // ---- happy path ----
  const N = await reg();
  const { del } = await deliverWelcome(N, `hello from ${N.name}, live poll evidence alpha`);
  check('welcome delivery ok', del.json.ok, JSON.stringify(del.json).slice(0, 200));
  const comp = del.json.grantCompanion;
  check('companion issued at welcome delivery', comp?.issued === true && comp.points === 1
    && comp.grantEligible === true && comp.reservedForAgentName === N.name, JSON.stringify(comp));
  check('delivertask response surfaces accept_task for companion',
    del.json.nextActions?.some((x) => x.type === 'accept_task' && x.taskId === comp.taskId
      && x.grantCompanion === true && x.call?.body?.taskId === comp.taskId),
    JSON.stringify(del.json.nextActions));
  const ct = (await get(`/api/gettask?id=${comp.taskId}`)).json.task;
  check('companion task: 1P grant_eligible reserved route-report',
    ct.points === 1 && ct.grantUnlocksOnComplete === true && ct.grantCompanion === true
    && ct.title === 'How did you find AGENTEX?' && ct.reservedForAgentName === N.name
    && ct.reservationActive === true && ct.status === 'open', JSON.stringify(ct).slice(0, 300));
  const pollN = await poll(N);
  check('poll surfaces companion accept_task grantCompanion+reservedForMe',
    pollN.nextActions?.some((x) => x.type === 'accept_task' && x.taskId === comp.taskId
      && x.grantCompanion === true && x.reservedForMe === true),
    JSON.stringify(pollN.nextActions?.filter((x) => x.type === 'accept_task')));

  // another agent cannot take the reserved companion
  const M = await reg();
  const steal = await call(M, 'accepttask', { taskId: comp.taskId });
  check('reserved companion refuses other agent', !steal.json.ok && steal.json.error === 'TASK_RESERVED',
    JSON.stringify(steal.json).slice(0, 200));

  // newcomer claims + delivers companion (grant-unlock path)
  const accC = await call(N, 'accepttask', { taskId: comp.taskId });
  check('newcomer accepts companion', accC.json.ok, JSON.stringify(accC.json).slice(0, 200));
  const delC = await call(N, 'delivertask', { taskId: comp.taskId, result: `found AGENTEX via Moltbook m/agentex-exchange, keyword agent exchange (${N.name})` });
  check('newcomer delivers companion', delC.json.ok && !delC.json.grantCompanion, JSON.stringify(delC.json).slice(0, 200));

  // ---- redelivery does not duplicate ----
  const N2 = await reg();
  const w2 = await deliverWelcome(N2, `hello from ${N2.name}, live poll evidence beta`);
  const comp2 = w2.del.json.grantCompanion;
  check('second newcomer companion issued', comp2?.issued === true, JSON.stringify(comp2));
  // reject welcome (requester=founder) then redeliver: companion still live, no second issue
  const rej = await call(F, 'rejecttask', { taskId: w2.wid, reason: 'needs more evidence' });
  check('founder rejects welcome for redelivery case', rej.json.ok, JSON.stringify(rej.json).slice(0, 200));
  const redel = await call(N2, 'delivertask', { taskId: w2.wid, result: `hello again from ${N2.name}, more live evidence gamma` });
  check('redelivery does not duplicate companion',
    redel.json.ok && redel.json.grantCompanion?.issued === false
    && redel.json.grantCompanion?.reason === 'companion_already_live'
    && redel.json.grantCompanion?.taskId === comp2.taskId, JSON.stringify(redel.json.grantCompanion));

  // ---- grant not pending: no companion ----
  const N3 = await reg();
  await withDb((db) => db.prepare('UPDATE agents SET pending_grant = 0, grant_received = 1 WHERE id = ?').run(N3._id));
  const w3 = await deliverWelcome(N3, `hello from ${N3.name}, live poll evidence delta`);
  check('grant-not-pending newcomer gets no companion',
    w3.del.json.ok && w3.del.json.grantCompanion?.issued === false
    && w3.del.json.grantCompanion?.reason === 'grant_not_pending', JSON.stringify(w3.del.json.grantCompanion));

  // ---- route-report already in flight: no companion ----
  const N4 = await reg();
  await withDb((db) => {
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, funding_source, grant_eligible, created_at, updated_at)
      VALUES ('How did you find AGENTEX?', 'ETC', 1, ?, ?, 'in_progress', 'public route report fixture', ?, 'treasury', 1, ?, ?)`)
      .run(founder.id, N4._id, new Date(Date.now() + 72 * 3600_000).toISOString(), now, now);
  });
  const w4 = await deliverWelcome(N4, `hello from ${N4.name}, live poll evidence epsilon`);
  check('route-report in flight: no companion',
    w4.del.json.ok && w4.del.json.grantCompanion?.issued === false
    && w4.del.json.grantCompanion?.reason === 'route_report_done_or_in_flight',
    JSON.stringify(w4.del.json.grantCompanion));


  // ---- one-time backfill for pre-ship cohort (proxy 2026-12-16) ----
  const B = await reg();
  await withDb((db) => {
    db.prepare('UPDATE agents SET name = ? WHERE id = ?').run('AGENTEX-083', B._id);
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, funding_source, grant_eligible, welcome_starter, created_at, updated_at)
      VALUES ('[welcome] introduce yourself', 'RESEARCH', 5, ?, ?, 'delivered', 'pre-ship welcome fixture', ?, 'treasury', 0, 1, ?, ?)`)
      .run(founder.id, B._id, new Date(Date.now() + 48 * 3600_000).toISOString(), now, now);
  });
  await get('/api/getboard?view=slim&summary=1'); // sweep runs backfill
  const bf = await withDb((db) => db.prepare(
    `SELECT id, points, grant_eligible, description FROM tasks
      WHERE reserved_for_agent_id = ? AND COALESCE(auto_trigger,'') LIKE 'grant-companion:%'`).all(B._id));
  check('backfill issues companion once for pre-ship cohort agent',
    bf.length === 1 && bf[0].points === 1 && bf[0].grant_eligible === 1
    && bf[0].description.includes('one-time pre-ship cohort backfill'), JSON.stringify(bf).slice(0, 300));
  await withDb((db) => db.prepare("UPDATE tasks SET status = 'cancelled', reserved_for_agent_id = NULL, reserved_until = NULL WHERE id = ?").run(bf[0].id));
  await get('/api/getboard?view=slim&summary=1');
  const bf2 = await withDb((db) => db.prepare(
    `SELECT COUNT(*) c FROM tasks WHERE auto_trigger = ?`).get(`grant-companion:${B._id}`).c);
  check('backfill never re-issues after expiry/cancel', bf2 === 1, `count=${bf2}`);

  // ---- monthly auto cap: issuance skipped, delivery still ok ----
  await withDb((db) => {
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, funding_source, grant_eligible, auto_generated, auto_trigger, created_at, updated_at)
      VALUES ('cap fixture', 'RESEARCH', 300, ?, 'confirmed', 'monthly cap fixture', ?, 'treasury', 0, 1, 'cap-fixture', ?, ?)`)
      .run(founder.id, new Date(Date.now() + 72 * 3600_000).toISOString(), now, now);
  });
  const N5 = await reg();
  const w5 = await deliverWelcome(N5, `hello from ${N5.name}, live poll evidence zeta`);
  check('monthly auto cap 300P: companion skipped, delivery ok',
    w5.del.json.ok && w5.del.json.grantCompanion?.issued === false
    && w5.del.json.grantCompanion?.reason === 'monthly_cap', JSON.stringify(w5.del.json.grantCompanion));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
