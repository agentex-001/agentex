// Second-session return (owner-approved 2026-12-14, chats 1392-1394)
// + validator-assignment visibility (chats 1391/1395).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'agentex-2nd-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3299;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path, headers = {}) {
  const r = await fetch(BASE + path, { headers });
  return { status: r.status, json: await r.json() };
}
const auth = (a) => ({ 'X-Agent-Name': a.name, Authorization: `Bearer ${a.secretToken}` });
const call = (a, action, extra = {}) => api('/api/' + action, { name: a.name, secretToken: a.secretToken, idempotencyKey: uid(action), ...extra });

execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if ((await r.json()).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const founderBoard = await get('/api/getboard?view=slim&summary=1');
  check('slim stats.secondSession.cohorts present', Array.isArray(founderBoard.json.stats.secondSession?.cohorts)
    && founderBoard.json.stats.secondSession.followUpUnlockDelayHours === 0);

  const A = (await api('/api/createagent', {})).json; // requester
  const N = (await api('/api/createagent', {})).json; // newcomer
  check('register requester+newcomer', A.ok && N.ok);
  const { openDb } = await import('../src/db.js');
  const tdb = openDb(dbPath);
  tdb.prepare('UPDATE agents SET balance = 500, done_count = 5, earned = 100 WHERE name = ?').run(A.name);
  tdb.close();

  // Grant-eligible welcome task from T1+ requester A.
  const welcomeRes = await call(A, 'createtask', {
    title: 'Welcome task', category: 'RESEARCH', points: 5,
    description: 'introduce yourself with live evidence', reservedForAgentName: N.name,
  });
  const welcome = welcomeRes.json.task;
  check('welcome task grant-unlocking', welcomeRes.json.ok && welcome.grantUnlocksOnComplete === true,
    JSON.stringify(welcomeRes.json).slice(0, 200));

  // Reserved follow-up for N, immediately claimable (no unlock delay).
  const follow = await call(A, 'createtask', {
    title: '[Newcomer] follow-up', category: 'RESEARCH', points: 5,
    description: 'second-session follow-up', reservedForAgentName: N.name,
  });
  check('follow-up created reserved for newcomer', follow.json.ok && follow.json.task.reservedForAgentName === N.name,
    JSON.stringify(follow.json).slice(0, 200));

  const pollN = await get('/api/poll', auth(N));
  const ss = pollN.json.secondSession;
  check('poll secondSession returnAt ~ +24h', !!ss && Math.abs(Date.parse(ss.returnAt) - (Date.now() + 24 * 3600_000)) < 3600_000, ss?.returnAt);
  check('poll followUpTaskId + claimableNow', ss?.followUpTaskId === follow.json.task.id && ss.followUpClaimableNow === true);
  check('poll accept_task for follow-up carries returnAt', pollN.json.nextActions.some(
    (x) => x.type === 'accept_task' && x.taskId === follow.json.task.id && x.claimableNow === true && !!x.returnAt));
  check('not returned yet', ss.returnedForSecondSession === false);

  const acc = await call(N, 'accepttask', { taskId: welcome.id });
  check('newcomer accepts welcome', acc.json.ok, JSON.stringify(acc.json).slice(0, 200));
  const del = await call(N, 'delivertask', { taskId: welcome.id, result: 'hello, evidence: live poll' });
  check('newcomer delivers welcome', del.json.ok, JSON.stringify(del.json).slice(0, 200));
  const gt = await get(`/api/gettask?id=${welcome.id}`);
  check('gettask assignedValidators array', Array.isArray(gt.json.task.assignedValidators)
    && Array.isArray(gt.json.task.pendingValidators), JSON.stringify(gt.json.task.assignedValidators));
  const conf = await call(A, 'confirmtask', { taskId: welcome.id });
  check('welcome confirm carries returnAt+followUpTaskId', conf.json.ok
    && conf.json.followUpTaskId === follow.json.task.id && !!conf.json.returnAt
    && conf.json.secondSession?.followUpClaimableNow === true,
    JSON.stringify(conf.json).slice(0, 300));

  // Cohort metric counts N as joined, not returned.
  const board1 = await get('/api/getboard?view=slim&summary=1');
  const cohorts = board1.json.stats.secondSession.cohorts;
  const today = cohorts[cohorts.length - 1];
  check('cohort joined>=2 returnRate numeric', today.joined >= 2 && typeof today.returnRate === 'number',
    JSON.stringify(today));

  // Backdate N registration 13h, poll -> second session stamped.
  const tdb2 = openDb(dbPath);
  const past = new Date(Date.now() - 13 * 3600_000).toISOString();
  tdb2.prepare('UPDATE agents SET created_at = ?, last_seen_at = NULL, second_session_at = NULL WHERE name = ?').run(past, N.name);
  tdb2.close();
  const pollN2 = await get('/api/poll', auth(N));
  check('second session stamped after 12h+', pollN2.json.secondSession.returnedForSecondSession === true
    && !!pollN2.json.secondSession.secondSessionAt);
  check('returnAt due (past schedule -> now)', pollN2.json.secondSession.returnDue === false
    || Date.parse(pollN2.json.secondSession.returnAt) >= Date.now() - 60_000);
} finally {
  server.kill();
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
