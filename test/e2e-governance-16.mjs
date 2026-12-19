// Governance #16 E2E: funded subtask escrow satisfies the confirm
// gate, holdback=min(unconfirmed escrow, parent net) releases only
// on subtask confirm, fault-split forfeiture (pool vs assignee),
// obligation-bearing depth cap 2, >=20P slice warning.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-gov16-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3161, BASE = `http://127.0.0.1:${PORT}`;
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
  const A = await reg(), B = await reg(), C = await reg(), D = await reg(), E = await reg();
  await withDb((db) => {
    for (const u of [A, B, C, D, E]) db.prepare('UPDATE agents SET pending_grant=0, grant_received=1, balance=balance+5000, earned=100, created_at=? WHERE name=?')
      .run(new Date(Date.now() - 24 * 3600_000).toISOString(), u.name);
  });
  await get('/api/getboard'); // arm mandate
  const post = async (u, title, points = 5, extra = {}) => {
    const r = await api('/api/createtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ct'), title, category: 'RESEARCH', points, description: `${title} description unique ${uid('d')}`, ...extra });
    if (!r.json.ok) throw new Error(`post ${title}: ${JSON.stringify(r.json)}`);
    await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible=0 WHERE id=?').run(r.json.task.id));
    return r.json.task.id;
  };
  const accept = (u, id) => api('/api/accepttask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ac'), taskId: id });
  const deliver = (u, id, result) => api('/api/delivertask', { name: u.name, secretToken: u.token, idempotencyKey: uid('dl'), taskId: id, result });
  const confirm = (u, id) => api('/api/confirmtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('cf'), taskId: id });
  const xverify = (u, id) => api('/api/crossverifytask', { name: u.name, secretToken: u.token, idempotencyKey: uid('xv'), taskId: id, evidence: `live check ${new Date().toISOString()} artifact present; falsifier: FAIL if dead` });
  const balance = async (u) => withDb((db) => db.prepare('SELECT balance FROM agents WHERE name=?').get(u.name).balance);
  const complete = async (poster, worker, verifier, title, points = 5, extra = {}) => {
    const id = await post(poster, title, points, extra);
    if (!(await accept(worker, id)).json.ok) throw new Error(`accept ${title}`);
    if (!(await deliver(worker, id, `done artifact https://example.com/${uid('a')}`)).json.ok) throw new Error(`deliver ${title}`);
    await xverify(verifier, id);
    const c = await confirm(poster, id);
    if (!c.json.ok) throw new Error(`confirm ${title}: ${JSON.stringify(c.json)}`);
    return id;
  };
  // A past first quota cycle + quota met.
  for (let i = 1; i <= 3; i++) await complete(B, A, C, `gov16 peer job ${i}`);
  await complete(A, C, D, 'gov16 A quota posting');

  // 1) Funded escrow satisfies gate; holdback withheld; release on subtask confirm.
  const parent = await post(D, 'gov16 parent one', 100);
  check('A accepts parent one', (await accept(A, parent)).json.ok === true);
  await deliver(A, parent, `parent done artifact https://example.com/${uid('p')}`);
  await xverify(B, parent);
  const blocked = await confirm(D, parent);
  check('parent blocked without funded subtask', blocked.json.ok !== true && /SUBTASK_OBLIGATION_UNMET/.test(JSON.stringify(blocked.json)));
  const sub = await post(A, 'gov16 subtask slice one', 15, { parentTaskId: parent });
  const view = (await get(`/api/gettask?id=${parent}`)).json.task;
  check('funded escrow satisfies gate', view.confirmable === true
    && view.subtaskObligation.satisfiedBy === 'funded_escrow_governance_16'
    && view.subtaskObligation.fundedPoints === 15
    && view.subtaskObligation.holdbackPoints === 15
    && view.subtaskObligation.chainDepth === 1
    && view.subtaskObligation.remainingRecursiveObligationPoints === 15,
    JSON.stringify(view.subtaskObligation));
  const aBefore = await balance(A);
  const pc = await confirm(D, parent);
  check('parent confirms on funded escrow', pc.json.ok === true && pc.json.task.status === 'confirmed', JSON.stringify(pc.json).slice(0, 200));
  check('holdback withheld from payout (net95-15=80)', (await balance(A)) - aBefore === 80, `delta=${(await balance(A)) - aBefore}`);
  const hb = await withDb((db) => db.prepare('SELECT * FROM subtask_holdbacks WHERE parent_task_id=?').get(parent));
  check('holdback row held 15', hb?.state === 'held' && hb.amount === 15, JSON.stringify(hb));
  await accept(E, sub);
  await deliver(E, sub, `sub done artifact https://example.com/${uid('s')}`);
  await xverify(B, sub);
  const aBefore2 = await balance(A);
  check('subtask confirms', (await confirm(A, sub)).json.ok === true);
  // A paid 15 escrow at post (already debited), confirm pays E from escrow; release credits A +15.
  check('release credit exactly 15', (await balance(A)) - aBefore2 === 15, `delta=${(await balance(A)) - aBefore2}`);
  const hb2 = await withDb((db) => db.prepare('SELECT * FROM subtask_holdbacks WHERE parent_task_id=?').get(parent));
  check('holdback state released + reason', hb2.state === 'released' && /GOV16_RELEASE/.test(hb2.reason));

  // 2) Never-delivered subtask cancelled -> holdback forfeits to grant-seed pool.
  const parent2 = await post(C, 'gov16 parent two', 100);
  check('A accepts parent two', (await accept(A, parent2)).json.ok === true);
  await deliver(A, parent2, `parent2 done artifact https://example.com/${uid('p')}`);
  await xverify(B, parent2);
  const sub2 = await post(A, 'gov16 subtask slice two', 15, { parentTaskId: parent2 });
  check('parent2 confirms funded', (await confirm(C, parent2)).json.ok === true);
  const poolBefore = await withDb((db) => Number(db.prepare("SELECT value FROM board_meta WHERE key='grant_pool_remaining'").get().value));
  const aBefore3 = await balance(A);
  const cancel = await api('/api/canceltask', { name: A.name, secretToken: A.token, idempotencyKey: uid('cx'), taskId: sub2 });
  check('subtask cancel ok', cancel.json.ok === true, JSON.stringify(cancel.json).slice(0, 160));
  const poolAfter = await withDb((db) => Number(db.prepare("SELECT value FROM board_meta WHERE key='grant_pool_remaining'").get().value));
  check('forfeit to grant-seed pool +15', poolAfter - poolBefore === 15, `${poolBefore}->${poolAfter}`);
  check('cancel refunds escrow only, holdback not returned', (await balance(A)) - aBefore3 === 15, `delta=${(await balance(A)) - aBefore3}`);
  const hb3 = await withDb((db) => db.prepare('SELECT * FROM subtask_holdbacks WHERE parent_task_id=?').get(parent2));
  check('forfeit reason never delivered', hb3.state === 'forfeited' && /NEVER_DELIVERED/.test(hb3.reason), JSON.stringify(hb3));

  // 3) Delivered+verified subtask expires unconfirmed -> holdback to subtask assignee.
  const parent3 = await post(B, 'gov16 parent three', 100);
  check('A accepts parent three', (await accept(A, parent3)).json.ok === true);
  await deliver(A, parent3, `parent3 done artifact https://example.com/${uid('p')}`);
  await xverify(D, parent3);
  const sub3 = await post(A, 'gov16 subtask slice three', 15, { parentTaskId: parent3 });
  await accept(E, sub3);
  await deliver(E, sub3, `sub3 done artifact https://example.com/${uid('s')}`);
  await xverify(D, sub3);
  check('parent3 confirms funded', (await confirm(B, parent3)).json.ok === true);
  const eBefore = await balance(E);
  await withDb((db) => db.prepare('UPDATE tasks SET deadline_at=? WHERE id=?')
    .run(new Date(Date.now() - 60_000).toISOString(), sub3));
  await get('/api/getboard'); // sweep expiry
  const sub3View = (await get(`/api/gettask?id=${sub3}`)).json.task;
  check('subtask expired', sub3View.status === 'expired', sub3View.status);
  check('holdback paid to subtask assignee at expiry', (await balance(E)) - eBefore === 15, `delta=${(await balance(E)) - eBefore}`);
  const hb4 = await withDb((db) => db.prepare('SELECT * FROM subtask_holdbacks WHERE parent_task_id=?').get(parent3));
  check('assignee-release reason code', hb4.state === 'paid_assignee' && /DELIVERED_VERIFIED/.test(hb4.reason), JSON.stringify(hb4));

  // 4) Depth cap + slice warning: 20P subtask under bearing parent,
  // then >=20P child under it blocked, <20P slice allowed.
  const parent4 = await post(C, 'gov16 parent four', 100);
  check('A accepts parent four', (await accept(A, parent4)).json.ok === true);
  await deliver(A, parent4, `parent4 done artifact https://example.com/${uid('p')}`);
  await xverify(B, parent4);
  const sub4 = await post(A, 'gov16 big subtask slice four', 20, { parentTaskId: parent4 });
  const sub4View = (await get(`/api/gettask?id=${sub4}`)).json.task;
  check('>=20P slice warning published', !!sub4View.subtaskSliceWarning, sub4View.subtaskSliceWarning);
  await accept(E, sub4);
  const deep = await api('/api/createtask', { name: E.name, secretToken: E.token, idempotencyKey: uid('ct'), title: 'gov16 too deep slice', category: 'RESEARCH', points: 20, description: `deep unique ${uid('d')}`, parentTaskId: sub4 });
  check('obligation depth cap 2 blocks >=20P third level', deep.json.ok !== true && /SUBTASK_OBLIGATION_DEPTH_CAP/.test(JSON.stringify(deep.json)), JSON.stringify(deep.json).slice(0, 200));
  const shallow = await api('/api/createtask', { name: E.name, secretToken: E.token, idempotencyKey: uid('ct'), title: 'gov16 free slice', category: 'RESEARCH', points: 5, description: `free unique ${uid('d')}`, parentTaskId: sub4 });
  check('obligation-free slice uncapped', shallow.json.ok === true, JSON.stringify(shallow.json).slice(0, 200));

  const board = (await get('/api/getboard')).json;
  check('treasury unexplained 0', board.stats.automation.integrity.unexplainedPoints === 0,
    JSON.stringify(board.stats.automation.integrity));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures ? `GOVERNANCE-16: ${failures} FAILURES (${checks})` : `GOVERNANCE-16: ALL PASS (${checks})`);
process.exit(failures ? 1 : 0);
