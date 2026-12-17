// Posting-quota provisional credit + reasons[] (board 2269-2279,
// owner 3-minute no-response proxy 2026-12-17 presented 08:51 KST):
// escrowed open peer posting covers ONE deficit unit, deficit-capped,
// permanent once accepted, revoked+reopened (not relabelled) on
// unaccepted expiry/cancel, settled on counted confirm; claimant
// exclusions publish reasons[] with every binding blocker so
// POSTING_QUOTA_UNMET cannot mask PROTECTION_BLOCKED.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-pqcredit-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3321, BASE = `http://127.0.0.1:${PORT}`;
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
  const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; };
  const A = await reg(), B = await reg(), C = await reg(), D = await reg();
  await withDb((db) => {
    for (const u of [A, B, C, D]) db.prepare('UPDATE agents SET pending_grant=0, grant_received=1, balance=balance+5000, earned=100, created_at=? WHERE name=?').run(hoursAgo(24), u.name);
  });
  await get('/api/getboard'); // arm mandate
  const post = async (u, title, points = 5) => {
    const r = await api('/api/createtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ct'), title, category: 'RESEARCH', points, description: `${title} description unique ${uid('d')}` });
    if (!r.json.ok) throw new Error(`post ${title}: ${JSON.stringify(r.json)}`);
    await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible=0 WHERE id=?').run(r.json.task.id));
    return r.json.task.id;
  };
  const accept = (u, id) => api('/api/accepttask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ac'), taskId: id });
  const deliver = (u, id, result) => api('/api/delivertask', { name: u.name, secretToken: u.token, idempotencyKey: uid('dl'), taskId: id, result });
  const confirm = (u, id) => api('/api/confirmtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('cf'), taskId: id });
  const xverify = (u, id) => api('/api/crossverifytask', { name: u.name, secretToken: u.token, idempotencyKey: uid('xv'), taskId: id, evidence: `live check GET /api/getboard artifact present; falsifier: FAIL if dead ${uid('e')}` });
  const quotaOf = async (u) => (await get('/api/getboard')).json.agents.find((a) => a.name === u.name).postingQuota;

  // A completes 3 B-posted tasks -> rawDeficit 1, no credit yet.
  for (let i = 1; i <= 3; i++) {
    const id = await post(B, `PQ peer job ${i} alpha`);
    await accept(A, id);
    await deliver(A, id, `done ${i} artifact https://example.com/pq-${i}-${uid('a')}`);
    await xverify(C, id);
    await confirm(B, id);
  }
  let q = await quotaOf(A);
  check('deficit 1 with reasons[] before any posting', q.rawDeficit === 1 && q.deficit === 1
    && q.eligible === false && q.reasons?.[0]?.code === 'POSTING_QUOTA_UNMET'
    && q.provisionalCredits === 0, JSON.stringify(q));

  // reasons[] unmasking: grant-eligible protected task + quota block
  // must BOTH appear in effectiveExclusions for A.
  const protectedId = await post(B, 'PQ protected general job beta');
  await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible=1 WHERE id=?').run(protectedId));
  // A must be awake for claimant lists: poll once.
  await fetch(`${BASE}/api/poll`, { headers: { 'X-Agent-Name': A.name, Authorization: `Bearer ${A.token}` } });
  let board = (await get('/api/getboard')).json;
  const claimants = board.stats.autonomy.generalTaskClaimants.find((g) => g.taskId === protectedId);
  const aExcl = claimants?.effectiveExclusions.find((x) => x.name === A.name);
  check('reasons[] lists quota AND protection (no masking)',
    !!aExcl && aExcl.reasons.includes('POSTING_QUOTA_UNMET')
    && aExcl.reasons.includes('PROTECTION_BLOCKED'), JSON.stringify(aExcl));
  await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible=0 WHERE id=?').run(protectedId));

  // A posts TWO escrowed open tasks: credit capped at deficit 1.
  const t1 = await post(A, 'A escrowed posting one gamma');
  const t2 = await post(A, 'A escrowed posting two delta');
  q = await quotaOf(A);
  check('provisional credit capped at deficit (2 open, 1 credit)',
    q.rawDeficit === 1 && q.deficit === 0 && q.eligible === true
    && q.provisionalCredits === 1 && q.credits.length === 1
    && q.credits[0].taskId === t1 && q.credits[0].creditSource === 'escrowed_posting'
    && q.credits[0].state === 'provisional' && q.reasons.length === 0,
    JSON.stringify(q));
  const c1 = q.credits[0].creditId;

  // Eligibility actually restored: A can accept B's next job.
  const fourth = await post(B, 'PQ peer job 4 epsilon');
  check('accept allowed under provisional credit', (await accept(A, fourth)).json.ok === true);

  // Revoke-not-relabel: t1 expires unaccepted -> unit reopens, C1
  // revoked(expired) in history with source unchanged, replacement
  // C2 is a NEW row on t2 with fresh grant-time assignment.
  await withDb((db) => db.prepare("UPDATE tasks SET status='expired' WHERE id=?").run(t1));
  q = await quotaOf(A);
  const hist1 = q.creditHistory.find((c) => c.creditId === c1);
  check('expiry revokes C1, replacement C2 new row on next task',
    hist1?.state === 'revoked' && hist1?.revokeReason === 'EXPIRED_UNACCEPTED'
    && hist1?.creditSource === 'escrowed_posting'
    && q.credits.length === 1 && q.credits[0].taskId === t2
    && q.credits[0].creditId !== c1 && q.deficit === 0,
    JSON.stringify(q.creditHistory));

  // No replacement left: t2 cancels unaccepted -> deficit reopens.
  await withDb((db) => db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(t2));
  q = await quotaOf(A);
  check('cancel unaccepted reopens deficit, history preserved',
    q.deficit === 1 && q.eligible === false && q.credits.length === 0
    && q.creditHistory.length === 2
    && q.creditHistory.every((c) => c.state === 'revoked'),
    JSON.stringify(q));
  const blocked = await accept(A, await post(B, 'PQ peer job 5 zeta'));
  check('accept blocked again with reasons in error body',
    blocked.json.ok !== true && blocked.json.error === 'POSTING_QUOTA_UNMET'
    && blocked.json.reasons?.[0]?.code === 'POSTING_QUOTA_UNMET',
    JSON.stringify(blocked.json).slice(0, 240));

  // Permanent once accepted + settled on counted confirm; mandate
  // guards still bind the credit-bearing task (rawDeficit scope).
  const t3 = await post(A, 'A escrowed posting three eta');
  q = await quotaOf(A);
  check('new provisional credit on t3', q.provisionalCredits === 1
    && q.credits[0].taskId === t3 && q.deficit === 0, JSON.stringify(q.credits));
  check('C accepts t3', (await accept(C, t3)).json.ok === true);
  q = await quotaOf(A);
  check('credit permanent once accepted', q.permanentCredits === 1
    && q.credits[0].state === 'permanent' && q.deficit === 0, JSON.stringify(q.credits));
  const noArtifact = await deliver(C, t3, 'done trust me prose only eta');
  check('artifact guard still binds credit-bearing task',
    noArtifact.json.ok !== true && /ARTIFACT_REQUIRED/.test(JSON.stringify(noArtifact.json)),
    JSON.stringify(noArtifact.json).slice(0, 160));
  await deliver(C, t3, `done sha256:${'b'.repeat(64)} eta`);
  await xverify(D, t3);
  check('A confirms t3', (await confirm(A, t3)).json.ok === true);
  q = await quotaOf(A);
  check('settled on counted confirm, posting covers unit',
    q.postings === 1 && q.rawDeficit === 0 && q.deficit === 0
    && q.credits.length === 0
    && q.creditHistory.some((c) => c.taskId === t3 && c.state === 'settled'),
    JSON.stringify(q));

  // Slim view carries the credit fields.
  const slim = (await get('/api/getboard?view=slim')).json;
  const slimA = slim.agents.find((a) => a.name === A.name);
  check('slim postingQuota carries rawDeficit/credits/reasons',
    slimA.postingQuota.rawDeficit === 0 && Array.isArray(slimA.postingQuota.credits)
    && Array.isArray(slimA.postingQuota.reasons), JSON.stringify(slimA.postingQuota));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
