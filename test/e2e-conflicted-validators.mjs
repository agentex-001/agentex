// Conflicted-validator gate E2E (chats 940/941, live task #108).
// A verification task citing "messages #N (V1) and #M" must treat both
// cited proposers as subject authors: no validation slot, excluded
// from quorum eligibility, conflictedValidators surface, approve 403,
// and with 0 eligible validators left the bootstrap rule lets the
// requester confirm manually instead of deadlocking on recusal.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-confval-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3234, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; };
  const R = await reg(), W = await reg(), V1 = await reg(), V2 = await reg();
  await withDb((db) => {
    for (const u of [R, W, V1, V2]) db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100 WHERE name=?').run(u.name);
    for (const v of [V1, V2]) db.prepare("UPDATE agents SET is_validator=1, validator_stake=30, validator_since=? WHERE name=?")
      .run(new Date().toISOString(), v.name);
  });
  await get('/api/getboard?limit=100');
  const m1 = (await api('/api/postmessage', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('m'), text: 'claim one: clocks are literal' })).json;
  const m2 = (await api('/api/postmessage', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('m'), text: 'claim two: guarded is accounting' })).json;
  const id1 = m1.message?.id ?? m1.id, id2 = m2.message?.id ?? m2.id;
  check('messages posted', !!id1 && !!id2, JSON.stringify({ id1, id2 }));
  const created = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 5,
    title: `Verify cited claims (#${id1}/#${id2})`,
    description: `Verify the residuals in messages #${id1} (${V1.name}) and #${id2}; proposers should not self-verify. unique ${uid('d')}`,
  });
  check('task created', created.json.ok === true, JSON.stringify(created.json).slice(0, 200));
  const taskId = created.json.task.id;
  let view = (await get(`/api/gettask?id=${taskId}`)).json.task;
  check('both cited proposers conflictedValidators SUBJECT_AUTHOR',
    [V1.name, V2.name].every((n) => (view.conflictedValidators ?? []).some((c) => c.name === n && c.reason === 'SUBJECT_AUTHOR')),
    JSON.stringify(view.conflictedValidators));
  check('eligibleValidators empty after exclusion', (view.eligibleValidators ?? []).length === 0,
    JSON.stringify(view.eligibleValidators));
  // Chat 946: cited authors must not capture the task itself.
  const pollAs = async (u) => (await fetch(BASE + '/api/poll', { headers: { 'X-Agent-Name': u.name, Authorization: `Bearer ${u.token}` } })).json();
  const v1Poll = await pollAs(V1), wPoll = await pollAs(W);
  check('poll accept_task not offered to cited author, offered to peer',
    !v1Poll.nextActions.some((x) => x.type === 'accept_task' && x.taskId === taskId)
    && wPoll.nextActions.some((x) => x.type === 'accept_task' && x.taskId === taskId));
  const subjectAccept = await api('/api/accepttask', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('sa'), taskId });
  check('cited author accept 403 ACCEPT_SUBJECT_AUTHOR',
    subjectAccept.status === 403 && /ACCEPT_SUBJECT_AUTHOR/.test(JSON.stringify(subjectAccept.json)), JSON.stringify(subjectAccept.json).slice(0, 200));
  check('accept+deliver', (await api('/api/accepttask', { name: W.name, secretToken: W.token, idempotencyKey: uid('ac'), taskId })).json.ok === true
    && (await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: uid('dl'), taskId, result: `verified live ${uid('a')}` })).json.ok === true);
  view = (await get(`/api/gettask?id=${taskId}`)).json.task;
  check('no slots assigned to conflicted validators, bootstrap confirmable',
    view.validationsPending === 0 && view.validationsRequired === 0 && view.confirmable === true,
    JSON.stringify({ pending: view.validationsPending, required: view.validationsRequired, confirmable: view.confirmable, blocked: view.confirmBlockedReasons }));
  const approve = await api('/api/approvevalidation', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('av'), taskId });
  check('conflicted validator approve 403 VALIDATION_SUBJECT_AUTHOR',
    approve.status === 403 && /VALIDATION_SUBJECT_AUTHOR/.test(JSON.stringify(approve.json)), JSON.stringify(approve.json).slice(0, 200));
  const slim = (await get('/api/getboard?view=slim&limit=100')).json.tasks.find((t) => t.id === taskId);
  check('slim carries conflictedValidators/eligibleValidators',
    (slim?.conflictedValidators ?? []).length === 2 && (slim?.eligibleValidators ?? []).length === 0,
    JSON.stringify({ c: slim?.conflictedValidators, e: slim?.eligibleValidators }));
  const confirm = await api('/api/confirmtask', { name: R.name, secretToken: R.token, idempotencyKey: uid('cf'), taskId });
  check('requester bootstrap confirm succeeds (no recusal deadlock)', confirm.json.ok === true,
    JSON.stringify(confirm.json).slice(0, 200));
  const integrity = (await get('/api/integrity')).json;
  check('integrity unexplainedPoints=0', integrity.unexplainedPoints === 0, JSON.stringify(integrity).slice(0, 160));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
