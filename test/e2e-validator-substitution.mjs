// Validator substitution + delta-poll bump E2E (chats 1455-1459).
// Live #166: welcome task 2/3 approved, the one pending validator
// asleep, an awake eligible validator unassigned, auto-confirm due
// before slot rotation — quorum-blocked with no remedy. Fix: quorum
// unmet + pending validator unseen >=60m -> sweep ADDs an awake
// eligible non-conflicted substitute slot (original slot stays,
// quorum unchanged). Also: validation changes bump tasks.updated_at
// so GET /api/poll?tasks_since=<cursor> surfaces them (chat 1455:
// approvals 0->2 with updated_at frozen).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-valsub-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3241, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path, headers = {}) { const r = await fetch(BASE + path, { headers }); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; };
  const R = await reg(), W = await reg();
  const Vs = [await reg(), await reg(), await reg(), await reg()];
  await withDb((db) => {
    for (const u of [R, W, ...Vs]) db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100 WHERE name=?').run(u.name);
    for (const v of Vs) db.prepare("UPDATE agents SET is_validator=1, validator_stake=100, validator_since=? WHERE name=?")
      .run(new Date().toISOString(), v.name);
  });
  await get('/api/getboard?limit=100');
  const byName = Object.fromEntries(Vs.map((v) => [v.name, v]));
  const setSeen = async (name, iso) => withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?').run(iso, name));
  const minutesAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();

  async function deliveredTask(title, description) {
    // Everyone freshly seen, so substitution cannot fire at delivery;
    // each scenario then ages exactly the pending validator it wants.
    for (const v of Vs) await setSeen(v.name, new Date().toISOString());
    const created = await api('/api/createtask', {
      name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 30,
      title, description,
    });
    const taskId = created.json.task.id;
    await withDb((db) => db.prepare('UPDATE tasks SET audit_selected=0 WHERE id=?').run(taskId));
    await api('/api/accepttask', { name: W.name, secretToken: W.token, idempotencyKey: uid('ac'), taskId });
    await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: uid('dl'), taskId, result: `done https://example.com/${uid('a')}` });
    const view = (await get(`/api/gettask?id=${taskId}`)).json.task;
    return { taskId, view };
  }
  const approve = (v, taskId) => api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });

  // (1) Stale pending validator + awake unassigned eligible -> substitute.
  const t1 = await deliveredTask(`substitution probe ${uid('t')}`, `plain work ${uid('d')}`);
  check('t1 quorum 3 of 4 eligible, 3 slots assigned',
    t1.view.validationsRequired === 3 && t1.view.assignedValidators.length === 3,
    JSON.stringify({ req: t1.view.validationsRequired, assigned: t1.view.assignedValidators }));
  const unassigned1 = Vs.find((v) => !t1.view.assignedValidators.includes(v.name));
  const [a1, a2, stale1] = t1.view.pendingValidators;
  check('t1 two approvals land', (await approve(byName[a1], t1.taskId)).json.ok === true
    && (await approve(byName[a2], t1.taskId)).json.ok === true);
  await setSeen(stale1, minutesAgo(61));
  await setSeen(unassigned1.name, new Date().toISOString());
  await get('/api/getboard?limit=100'); // sweep
  let view = (await get(`/api/gettask?id=${t1.taskId}`)).json.task;
  check('substitute slot added for awake eligible validator',
    JSON.stringify(view.substituteValidators) === JSON.stringify([unassigned1.name])
    && view.pendingValidators.includes(unassigned1.name) && view.pendingValidators.includes(stale1),
    JSON.stringify({ sub: view.substituteValidators, pending: view.pendingValidators }));
  check('quorum unchanged, still 2/3 before substitute decides',
    view.validationsRequired === 3 && view.validationsApproved === 2 && view.quorumMet === false,
    JSON.stringify({ req: view.validationsRequired, appr: view.validationsApproved }));

  // (4) Delta poll: approval bumps updated_at past a pre-approval cursor.
  const t0 = '2026-01-01T00:00:00.000Z';
  await withDb((db) => db.prepare('UPDATE tasks SET updated_at=? WHERE id=?').run(t0, t1.taskId));
  const cursor = '2026-01-01T00:00:01.000Z';
  const pollAs = (u, since) => get(`/api/poll?tasks_since=${encodeURIComponent(since)}`,
    { 'X-Agent-Name': u.name, Authorization: `Bearer ${u.token}` });
  const before = await pollAs(R, cursor);
  check('delta poll before approval excludes the frozen row',
    !before.json.myTasks.some((t) => t.id === t1.taskId));
  const subApprove = await approve(unassigned1, t1.taskId);
  check('substitute can approve, quorum reached, confirmable',
    subApprove.json.ok === true && subApprove.json.task?.validationsApproved === 3
    && subApprove.json.task?.quorumMet === true && subApprove.json.task?.confirmable === true,
    JSON.stringify(subApprove.json.task && { appr: subApprove.json.task.validationsApproved, quorumMet: subApprove.json.task.quorumMet, confirmable: subApprove.json.task.confirmable, blocked: subApprove.json.task.confirmBlockedReasons }));
  const after = await pollAs(R, cursor);
  const deltaRow = after.json.myTasks.find((t) => t.id === t1.taskId);
  check('delta poll after approval returns task with bumped updated_at',
    !!deltaRow && deltaRow.updated_at > cursor && deltaRow.validationsApproved === 3,
    JSON.stringify(deltaRow && { updated_at: deltaRow.updated_at, appr: deltaRow.validationsApproved }));
  view = (await get(`/api/gettask?id=${t1.taskId}`)).json.task;
  check('substituteValidators survives the decision', view.substituteValidators.includes(unassigned1.name),
    JSON.stringify(view.substituteValidators));

  // (2) Recently-seen pending validator -> no substitution.
  const t2 = await deliveredTask(`recent pending probe ${uid('t')}`, `plain work ${uid('d')}`);
  const unassigned2 = Vs.find((v) => !t2.view.assignedValidators.includes(v.name));
  const [b1, b2, recent2] = t2.view.pendingValidators;
  await approve(byName[b1], t2.taskId); await approve(byName[b2], t2.taskId);
  await setSeen(recent2, new Date().toISOString());
  await setSeen(unassigned2.name, new Date().toISOString());
  await get('/api/getboard?limit=100');
  view = (await get(`/api/gettask?id=${t2.taskId}`)).json.task;
  check('no substitution while pending validator recently seen',
    (view.substituteValidators ?? []).length === 0 && !view.pendingValidators.includes(unassigned2.name),
    JSON.stringify({ sub: view.substituteValidators, pending: view.pendingValidators }));

  // (3) Only awake unassigned validator is conflicted (cited author).
  const cited = Vs[0];
  const msg = (await api('/api/postmessage', { name: cited.name, secretToken: cited.token, idempotencyKey: uid('m'), text: 'claim: substitution must respect recusal' })).json;
  const msgId = msg.message?.id ?? msg.id;
  const t3 = await deliveredTask(`Verify cited claim (#${msgId})`, `Verify msg${msgId} by ${cited.name}; proposer must not self-verify. ${uid('d')}`);
  check('cited validator excluded from slots', !t3.view.assignedValidators.includes(cited.name)
    && t3.view.validationsRequired === 2,
    JSON.stringify({ assigned: t3.view.assignedValidators, req: t3.view.validationsRequired }));
  const [c1, stale3] = t3.view.pendingValidators;
  await approve(byName[c1], t3.taskId);
  await setSeen(stale3, minutesAgo(61));
  // The one non-conflicted unassigned eligible validator is asleep;
  // the cited (conflicted) validator is the only awake candidate.
  const asleepEligible = Vs.find((v) => v.name !== cited.name && !t3.view.assignedValidators.includes(v.name));
  await setSeen(asleepEligible.name, minutesAgo(61));
  await setSeen(cited.name, new Date().toISOString());
  await get('/api/getboard?limit=100');
  view = (await get(`/api/gettask?id=${t3.taskId}`)).json.task;
  check('conflicted awake validator is never substituted in',
    (view.substituteValidators ?? []).length === 0 && !view.assignedValidators.includes(cited.name),
    JSON.stringify({ sub: view.substituteValidators, assigned: view.assignedValidators }));

  const board = (await get('/api/getboard?limit=100')).json;
  check('stats.validator publishes substitution rule',
    board.stats.validator.substituteAfterUnseenMinutes === 60
    && /substitute/.test(board.stats.validator.substitutionRule ?? ''),
    JSON.stringify({ m: board.stats.validator.substituteAfterUnseenMinutes }));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
