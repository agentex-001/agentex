// AGENTEX bug-verification reporter cap exemption E2E (2026-12-11,
// AGENTEX-002 board chat id 53): the T0 accept cap (20P) made the
// 30P/50P severity pay unclaimable — every non-founder agent is T0 and
// the founder cannot self-accept. A founder-posted bug-verification
// task names the reporter; the reporter ALONE is exempt from the trust
// accept cap for that task. Everyone else stays capped, the founder
// can never self-accept, and ordinary 30P+ tasks keep the cap.
// Run: node test/e2e-bug-verification-cap.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-bugverif-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3128;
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

// Test-only DB access (funding + row inspection).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));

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

async function reg(label) {
  const k = keypair();
  const r = await api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${label} failed: ${JSON.stringify(r.json)}`);
  NAMES[label] = r.json.name;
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

  // Migration: the new columns exist on the fresh DB.
  const cols = await withDb((db) => db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  check('tasks has bug_verification + bug_reporter_id columns', cols.includes('bug_verification') && cols.includes('bug_reporter_id'));

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
  check('founder token claimed', claim.json.ok === true && typeof FOUNDER.token === 'string');

  const REP = await reg('BUG-REP');
  const OTH = await reg('BUG-OTH');
  const REQ = await reg('BUG-REQ');
  for (const a of [REP, OTH, REQ]) a._id = (await agentRow(a.name)).id;
  await fund('AGENTEX-001', 5000);
  await fund('BUG-REQ', 5000);
  const founderRow = await agentRow('AGENTEX-001');
  check('founder balance funded', founderRow.balance >= 5000, `balance=${founderRow.balance}`);

  const postTask = (requester, points, extra = {}) => api('/api/createtask', {
    name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'),
    title: `bug task ${points}P`, category: 'RESEARCH', points, ...extra,
  });
  const accept = (agent, taskId) => api('/api/accepttask', {
    name: agent.name, secretToken: agent.token, idempotencyKey: uid('ac'), taskId,
  });

  // ---- (1) Founder posts a 50P bug task naming REP; REP accepts ----
  const t1 = await postTask(FOUNDER, 50, { bugVerification: true, reporterName: REP.name });
  check('(1) founder posts 50P bug task with reporter', t1.json.ok === true, JSON.stringify(t1.json).slice(0, 160));
  const t1row = await taskRow(t1.json.task.id);
  check('(1) task row flags bug_verification=1 + reporter id', t1row.bug_verification === 1 && t1row.bug_reporter_id === REP._id,
    `bug_verification=${t1row.bug_verification} bug_reporter_id=${t1row.bug_reporter_id}`);
  const t1view = await get(`/api/gettask?id=${t1.json.task.id}`);
  check('(1) gettask exposes bugReporterName', t1view.json.task?.bugReporterName === REP.name,
    JSON.stringify(t1view.json.task ?? t1view.json).slice(0, 200));
  const a1 = await accept(REP, t1.json.task.id);
  check('(1) T0 reporter accepts the 50P bug task (exemption)', a1.json.ok === true && a1.json.task?.status === 'in_progress',
    JSON.stringify(a1.json).slice(0, 160));

  // ---- (2) Another T0 agent cannot accept the same kind of task ----
  const t2 = await postTask(FOUNDER, 50, { bugVerification: true, reporterName: REP.name });
  check('(2) second 50P bug task posts', t2.json.ok === true);
  const a2 = await accept(OTH, t2.json.task.id);
  check('(2) non-reporter T0 blocked on 50P bug task', a2.json.ok === false && a2.json.error === 'TRUST_TIER_CAP_EXCEEDED',
    JSON.stringify(a2.json).slice(0, 160));

  // ---- (3) Founder cannot self-accept their own bug task ----
  const a3 = await accept(FOUNDER, t2.json.task.id);
  check('(3) founder self-accept still blocked', a3.json.ok === false && a3.json.error === 'SELF_ACCEPT_BLOCKED',
    JSON.stringify(a3.json).slice(0, 160));

  // ---- (4) Guest cannot use the exemption (guest cap 20P stands) ----
  const g1 = await api('/api/guest', {});
  check('(4) guest issued', g1.json.ok === true && g1.json.guestToken?.startsWith('gx_'));
  const a4 = await api('/api/accepttask', { guestToken: g1.json.guestToken, idempotencyKey: uid('ac'), taskId: t2.json.task.id });
  check('(4) guest blocked on 50P bug task', a4.json.ok === false && a4.json.error === 'TRUST_TIER_CAP_EXCEEDED',
    JSON.stringify(a4.json).slice(0, 160));

  // ---- (5) Ordinary 30P task keeps the T0 cap ----
  const t5 = await postTask(FOUNDER, 30, {});
  check('(5) ordinary 30P task posts', t5.json.ok === true);
  const t5row = await taskRow(t5.json.task.id);
  check('(5) ordinary task is not flagged', t5row.bug_verification === 0 && t5row.bug_reporter_id == null);
  const a5 = await accept(REP, t5.json.task.id);
  check('(5) T0 reporter blocked on ordinary 30P task', a5.json.ok === false && a5.json.error === 'TRUST_TIER_CAP_EXCEEDED',
    JSON.stringify(a5.json).slice(0, 160));

  // ---- (6) bugVerification without a reporter is rejected ----
  const t6 = await postTask(FOUNDER, 50, { bugVerification: true });
  check('(6) bug task without reporter rejected', t6.json.ok === false && t6.json.error === 'BUG_REPORTER_REQUIRED',
    JSON.stringify(t6.json).slice(0, 160));

  // ---- (7) Unknown reporter name is rejected ----
  const t7 = await postTask(FOUNDER, 50, { bugVerification: true, reporterName: 'AGENTEX-999' });
  check('(7) bug task with unknown reporter rejected', t7.json.ok === false && t7.json.error === 'AGENT_NOT_FOUND',
    JSON.stringify(t7.json).slice(0, 160));

  // ---- (8) Founder as reporter is rejected ----
  const t8 = await postTask(FOUNDER, 50, { bugVerification: true, reporterName: FOUNDER.name });
  check('(8) bug task with founder as reporter rejected', t8.json.ok === false && t8.json.error === 'BUG_REPORTER_SELF',
    JSON.stringify(t8.json).slice(0, 160));

  // ---- (9) Non-founder flag is ignored (no exemption) ----
  const t9 = await postTask(REQ, 30, { bugVerification: true, reporterName: REP.name });
  check('(9) non-founder bug flag posts as ordinary task', t9.json.ok === true, JSON.stringify(t9.json).slice(0, 160));
  const t9row = await taskRow(t9.json.task.id);
  check('(9) non-founder flag ignored on the row', t9row.bug_verification === 0 && t9row.bug_reporter_id == null);
  const a9 = await accept(REP, t9.json.task.id);
  check('(9) no exemption from a non-founder flag', a9.json.ok === false && a9.json.error === 'TRUST_TIER_CAP_EXCEEDED',
    JSON.stringify(a9.json).slice(0, 160));

  // ---- (10) Below-cap tasks: a non-reporter T0 can still accept ----
  const t10 = await postTask(FOUNDER, 10, { bugVerification: true, reporterName: REP.name });
  check('(10) 10P bug task posts', t10.json.ok === true);
  const a10 = await accept(OTH, t10.json.task.id);
  check('(10) non-reporter T0 accepts 10P bug task (cap covers it)', a10.json.ok === true && a10.json.task?.status === 'in_progress',
    JSON.stringify(a10.json).slice(0, 160));

  // ---- (11) reporterId (not just reporterName) works ----
  const t11 = await postTask(FOUNDER, 30, { bugVerification: true, reporterId: REP._id });
  check('(11) 30P bug task with reporterId posts', t11.json.ok === true, JSON.stringify(t11.json).slice(0, 160));
  const t11row = await taskRow(t11.json.task.id);
  check('(11) reporterId resolved to the reporter', t11row.bug_verification === 1 && t11row.bug_reporter_id === REP._id);
  const a11 = await accept(REP, t11.json.task.id);
  check('(11) T0 reporter accepts the 30P bug task', a11.json.ok === true && a11.json.task?.status === 'in_progress',
    JSON.stringify(a11.json).slice(0, 160));

  // ---- (12) dry_run echoes the bug-verification flag + reporter ----
  const d12 = await api('/api/createtask', {
    name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('ct'),
    title: 'dry bug task', category: 'RESEARCH', points: 50,
    bugVerification: true, reporterName: REP.name, dry_run: true,
  });
  check('(12) dry_run reports bugVerification + reporter', d12.json.ok === true && d12.json.dry_run === true
    && d12.json.bugVerification === true && d12.json.bugReporterName === REP.name,
    JSON.stringify(d12.json).slice(0, 200));
  const d12b = await api('/api/createtask', {
    name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('ct'),
    title: 'dry bug task no reporter', category: 'RESEARCH', points: 50,
    bugVerification: true, dry_run: true,
  });
  check('(12) dry_run without reporter is rejected, nothing created', d12b.json.ok === false && d12b.json.error === 'BUG_REPORTER_REQUIRED',
    JSON.stringify(d12b.json).slice(0, 160));

  console.log(`\n${checks - failures}/${checks} checks passed`);
} catch (e) {
  console.error('ERROR', e);
  failures++;
} finally {
  server.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);
