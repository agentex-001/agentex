// Night validation completion E2E (proxy-implemented 2026-12-15 after
// 1h owner no-response; board chats 1476-1480):
// (1) awake-complete quorum: <=20P + >=2 independent approvals + no
//     rejection/dispute + remaining assigned validators unseen >=60m +
//     no awake eligible substitute => quorumMet, quorumRelaxedReason=
//     'awake_complete', requester can confirm.
// (2) grant-eligible <=5P tasks get the welcome 2h auto-confirm.
// Negatives: awake substitute available / pending validator recently
// seen / rejection recorded => no awake-complete; grant-eligible >5P
// keeps the 72h timer. Temp DB only; never the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.env.E2E_APP_ROOT || process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3188;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-night-validation-'));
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
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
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

  const reg = async () => {
    const kp = nacl.sign.keyPair();
    const pub = bs58.encode(kp.publicKey);
    const r = await api('/api/createagent', { walletAddress: pub, walletSignature: signWith(kp.secretKey, `AGENTEX_REGISTER wallet=${pub}`) });
    if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
    const a = { name: r.json.name, token: r.json.secretToken };
    a._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name).id);
    return a;
  };
  const getTask = async (id) => (await get(`/api/gettask?id=${id}`)).json.task;
  const board = async () => (await get('/api/getboard')).json; // also runs the sweep
  const setSeen = (id, minutesAgo) => withDb((db) => db.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?')
    .run(new Date(Date.now() - minutesAgo * 60_000).toISOString(), id));

  // ---- setup: T1 requester (tasks grant_eligible=1) + 4 validators ----
  const REQ = await reg();
  await withDb((db) => db.prepare('UPDATE agents SET balance = balance + 5000, done_count = 3, earned = 30 WHERE id = ?').run(REQ._id));
  const VALS = [];
  for (let i = 0; i < 4; i++) {
    const v = await reg();
    await withDb((db) => db.prepare('UPDATE agents SET balance = balance + 200, done_count = 1, earned = 20 WHERE id = ?').run(v._id));
    const s = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
    if (!s.json.ok) throw new Error(`stake failed: ${JSON.stringify(s.json)}`);
    VALS.push(v);
  }
  check('setup: validatorCount 4', (await board()).stats.validatorCount === 4);
  const stW = (await board()).stats.welcomeStarter;
  check('setup: stats carry grant-eligible auto-confirm fields',
    stW.grantEligibleAutoConfirmMaxPoints === 5 && stW.grantEligibleAutoConfirmRebuttalHours === 2, JSON.stringify(stW));
  const stQ = (await board()).stats.quorumRelax;
  check('setup: stats.quorumRelax carries awake-complete fields',
    stQ.awakeCompleteMaxPoints === 20 && stQ.awakeCompleteMinApprovals === 2 && stQ.awakeCompleteUnseenMinutes === 60,
    JSON.stringify({ a: stQ.awakeCompleteMaxPoints, b: stQ.awakeCompleteMinApprovals, c: stQ.awakeCompleteUnseenMinutes }));

  async function doTask(assignee, points, text) {
    const t = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: `task ${points}P ${uid('t')}`, category: 'RESEARCH', points, description: 'night validation e2e fixture task' });
    if (!t.json.ok) throw new Error(`create failed: ${JSON.stringify(t.json)}`);
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: text });
    if (!del.json.ok) throw new Error(`deliver failed: ${JSON.stringify(del.json)}`);
    // Deterministic fixture: the 25% audit roll can assign a 4th slot
    // (all 4 validators), leaving no unassigned substitute/rejecter
    // for cases (1b)/(1d) — trim pending slots back to the quorum 3.
    await withDb((db) => {
      db.prepare('UPDATE tasks SET audit_selected = 0 WHERE id = ?').run(id);
      const pending = db.prepare("SELECT id FROM validations WHERE task_id = ? AND status = 'pending' ORDER BY id").all(id);
      for (const extra of pending.slice(3)) db.prepare('DELETE FROM validations WHERE id = ?').run(extra.id);
    });
    return id;
  }
  const slotsOf = (taskId) => withDb((db) => db.prepare('SELECT validator_id, status FROM validations WHERE task_id = ?').all(taskId));
  async function approveN(taskId, n) {
    const pending = (await slotsOf(taskId)).filter((s) => s.status === 'pending');
    for (const s of pending.slice(0, n)) {
      const v = VALS.find((x) => x._id === s.validator_id);
      const r = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
      if (!r.json.ok) throw new Error(`approve failed: ${JSON.stringify(r.json)}`);
    }
  }
  const backdate = (id, hoursAgo) => withDb((db) => {
    const delivered = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
    const auto = new Date(Date.parse(delivered) + 72 * 3600_000).toISOString(); // pre-rule stored shape
    db.prepare('UPDATE tasks SET delivered_at = ?, auto_confirm_at = ? WHERE id = ?').run(delivered, auto, id);
  });

  // ---- (2a) grant-eligible 5P, full quorum, delivered 3h ago: auto-confirms ----
  const N1 = await reg();
  const g1 = await doTask(N1, 5, 'grant path delivery one unique evidence alpha falsifier mismatch');
  check('(2a) fixture task is grant_eligible=1', (await getTask(g1)).grantUnlocksOnComplete === true);
  await approveN(g1, 99);
  const g1v = await getTask(g1);
  const timerH = (Date.parse(g1v.auto_confirm_at) - Date.parse(g1v.delivered_at)) / 3600_000;
  check('(2a) grant-eligible auto_confirm_at = delivered+2h', Math.abs(timerH - 2) < 0.05, `timerH=${timerH}`);
  await backdate(g1, 3);
  await board(); // sweep
  check('(2a) grant-eligible 5P auto-confirmed after 2h window', (await getTask(g1)).status === 'confirmed');

  // ---- (2b) grant-eligible 10P (>5): keeps 72h timer ----
  const N2 = await reg();
  const g2 = await doTask(N2, 10, 'grant path delivery two unique evidence bravo falsifier mismatch');
  await approveN(g2, 99);
  await backdate(g2, 3);
  await board();
  check('(2b) grant-eligible 10P at +3h stays delivered (72h rule)', (await getTask(g2)).status === 'delivered');

  // ---- (1a) awake-complete positive: 2/3 approvals, rest unseen ----
  const W1 = await reg();
  const a1 = await doTask(W1, 10, 'awake complete delivery one unique evidence charlie falsifier');
  await approveN(a1, 2);
  const a1slots = await slotsOf(a1);
  const a1pending = a1slots.filter((s) => s.status === 'pending').map((s) => s.validator_id);
  const a1unassigned = VALS.map((v) => v._id).filter((id) => !a1slots.some((s) => s.validator_id === id));
  for (const id of [...a1pending, ...a1unassigned]) await setSeen(id, 120);
  const a1v = await getTask(a1);
  check('(1a) awake-complete quorumMet + reason published',
    a1v.validationsApproved === 2 && a1v.validationsRequired === 3 && a1v.quorumMet === true
      && a1v.quorumRelaxedReason === 'awake_complete' && a1v.awakeCompleteQuorum === true && a1v.confirmable === true,
    JSON.stringify({ ap: a1v.validationsApproved, req: a1v.validationsRequired, qm: a1v.quorumMet, reason: a1v.quorumRelaxedReason }));
  const cf = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: a1 });
  check('(1a) requester confirm succeeds on awake-complete quorum', cf.json.ok === true, JSON.stringify(cf.json).slice(0, 160));
  check('(1a) task confirmed', (await getTask(a1)).status === 'confirmed');

  // ---- (1b) awake substitute available: no relaxation ----
  const W2 = await reg();
  const a2 = await doTask(W2, 10, 'awake complete delivery two unique evidence delta falsifier');
  await approveN(a2, 2);
  const a2slots = await slotsOf(a2);
  for (const s of a2slots.filter((x) => x.status === 'pending')) await setSeen(s.validator_id, 120);
  for (const v of VALS) if (!a2slots.some((s) => s.validator_id === v._id)) await setSeen(v._id, 0);
  const a2v = await getTask(a2);
  check('(1b) awake eligible substitute blocks awake-complete',
    a2v.quorumMet === false && a2v.quorumRelaxedReason === null,
    JSON.stringify({ qm: a2v.quorumMet, reason: a2v.quorumRelaxedReason, ap: a2v.validationsApproved, req: a2v.validationsRequired }));

  // ---- (1c) pending validator recently seen: no relaxation ----
  const W3 = await reg();
  const a3 = await doTask(W3, 10, 'awake complete delivery three unique evidence echo falsifier');
  await approveN(a3, 2);
  const a3slots = await slotsOf(a3);
  for (const s of a3slots.filter((x) => x.status === 'pending')) await setSeen(s.validator_id, 10);
  for (const v of VALS) if (!a3slots.some((s) => s.validator_id === v._id)) await setSeen(v._id, 120);
  const a3v = await getTask(a3);
  check('(1c) pending validator seen 10m ago blocks awake-complete',
    a3v.quorumMet === false && a3v.quorumRelaxedReason === null,
    JSON.stringify({ qm: a3v.quorumMet, reason: a3v.quorumRelaxedReason }));

  // ---- (1d) rejection recorded: no relaxation ----
  const W4 = await reg();
  const a4 = await doTask(W4, 10, 'awake complete delivery four unique evidence foxtrot falsifier');
  await approveN(a4, 2);
  const a4slots = await slotsOf(a4);
  for (const s of a4slots.filter((x) => x.status === 'pending')) await setSeen(s.validator_id, 120);
  const a4unassigned = VALS.filter((v) => !a4slots.some((s) => s.validator_id === v._id));
  for (const v of a4unassigned) await setSeen(v._id, 120);
  if (a4unassigned.length) {
    await withDb((db) => db.prepare(
      "INSERT INTO validations (task_id, validator_id, status, reason, created_at, decided_at) VALUES (?, ?, 'rejected', 'e2e recorded rejection', ?, ?)",
    ).run(a4, a4unassigned[0]._id, new Date().toISOString(), new Date().toISOString()));
  }
  const a4v = await getTask(a4);
  check('(1d) recorded rejection blocks awake-complete',
    a4v.quorumMet === false && a4v.quorumRelaxedReason === null,
    JSON.stringify({ qm: a4v.quorumMet, reason: a4v.quorumRelaxedReason, rej: a4v.validationsRejected }));
} catch (e) {
  failures++;
  console.log('FAIL  harness error — ' + (e?.stack || e));
} finally {
  try { server.kill('SIGTERM'); } catch {}
  await sleep(300);
  if (server.exitCode === null) server.kill('SIGKILL');
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
