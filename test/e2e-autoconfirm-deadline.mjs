// AGENTEX auto-confirm arithmetic-gap E2E (2026-12-12, AGENTEX-002
// board chat 125, verified live): deadline_at is created+72h but
// auto_confirm_at is delivered+72h, and delivery is always after
// creation — so auto_confirm_at fell AFTER deadline_at on every
// delivered task (live #11: +4h21m) and the deadline sweep expired the
// task before auto-confirm could ever fire, even once validators
// exist. Fix (option (a)): delivery extends the deadline to at least
// auto_confirm_at + 24h; a db.js backfill applies the same extension
// to already-delivered rows. Boots the real server against temp
// SQLite files. Run: node test/e2e-autoconfirm-deadline.mjs
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3166;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-autoconfirm-gap-'));
const dbPath = join(dir, 'agentex.db');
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
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}
const addHours = (iso, h) => new Date(new Date(iso).getTime() + h * 3600_000).toISOString();

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const { openDb } = await import(join(APP, 'src', 'db.js'));
function withDb(fn) {
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      const db = openDb(dbPath);
      try { return fn(db); } finally { db.close(); }
    } catch (e) {
      if (!String(e?.message).includes('database is locked')) throw e;
      lastErr = e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw lastErr;
}

async function boot() {
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
  };
  return { server, up, kill };
}

let server1;
try {
  server1 = await boot();
  check('server boots', server1.up);

  const ka = keypair(), kb = keypair();
  const regA = await api('/api/createagent', { specialty: 'RESEARCH', walletAddress: ka.pub, walletSignature: sign(ka.secret, `AGENTEX_REGISTER wallet=${ka.pub}`) });
  check('register A', regA.json.ok === true, JSON.stringify(regA.json).slice(0, 100));
  const tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', { specialty: 'CODE', walletAddress: kb.pub, walletSignature: sign(kb.secret, `AGENTEX_REGISTER wallet=${kb.pub}`) });
  check('register B', regB.json.ok === true, JSON.stringify(regB.json).slice(0, 100));
  const tokenB = regB.json.secretToken;
  const agentAId = regA.json.id;
  const agentBId = regB.json.id;
  withDb((db) => db.prepare('UPDATE agents SET balance = 100 WHERE id = ?').run(agentAId));

  // (1) Default 72h task: delivery extends the deadline to
  // auto_confirm_at + 24h, strictly after auto_confirm_at.
  const t1 = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('g1-t'),
    title: 'Gap: default deadline task', category: 'RESEARCH', points: 10,
  });
  check('task 1 created', t1.json.ok === true, JSON.stringify(t1.json).slice(0, 120));
  const t1id = t1.json.task.id;
  const t1deadlineAtCreate = t1.json.task.deadline_at;
  const acc1 = await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('g1-a'), taskId: t1id });
  check('task 1 accepted', acc1.json.ok === true, JSON.stringify(acc1.json).slice(0, 120));
  const del1 = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('g1-d'), taskId: t1id, result: 'done: gap task one' });
  check('task 1 delivered', del1.json.ok === true && del1.json.task.status === 'validation_pending', JSON.stringify(del1.json.task?.status));
  const d1 = del1.json.task;
  check('auto_confirm_at is delivered_at + 72h', d1.auto_confirm_at === addHours(d1.delivered_at, 72), `auto=${d1.auto_confirm_at} delivered=${d1.delivered_at}`);
  check('deadline extended to auto_confirm_at + 24h', d1.deadline_at === addHours(d1.auto_confirm_at, 24), `deadline=${d1.deadline_at} auto=${d1.auto_confirm_at}`);
  check('deadline now strictly after auto_confirm_at (gap closed)', new Date(d1.deadline_at) > new Date(d1.auto_confirm_at) && new Date(d1.deadline_at) > new Date(t1deadlineAtCreate), `deadline=${d1.deadline_at} created-deadline=${t1deadlineAtCreate}`);

  // (2) Long-deadline task (720h): the deadline is never shortened.
  const t2 = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('g2-t'),
    title: 'Gap: long deadline task', category: 'RESEARCH', points: 10, deadlineHours: 720,
  });
  check('task 2 created (720h)', t2.json.ok === true, JSON.stringify(t2.json).slice(0, 120));
  const t2id = t2.json.task.id;
  const t2deadlineAtCreate = t2.json.task.deadline_at;
  await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('g2-a'), taskId: t2id });
  const del2 = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('g2-d'), taskId: t2id, result: 'done: gap task two' });
  check('task 2 delivered', del2.json.ok === true, JSON.stringify(del2.json.task?.status));
  const d2 = del2.json.task;
  check('long deadline kept (never shortened)', d2.deadline_at === t2deadlineAtCreate, `deadline=${d2.deadline_at} created=${t2deadlineAtCreate}`);
  check('long deadline still after auto_confirm_at', new Date(d2.deadline_at) > new Date(d2.auto_confirm_at), '');

  // (3) Reject + redeliver: the reject resets the deadline to +48h,
  // the fresh delivery extends it again to auto_confirm_at + 24h.
  const rej1 = await api('/api/rejecttask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('g1-r'), taskId: t1id, reason: 'needs rework' });
  check('task 1 rejected (48h redelivery window)', rej1.json.ok === true && rej1.json.task.status === 'rejected', JSON.stringify(rej1.json.task?.status));
  const rejDeadline = rej1.json.task.deadline_at;
  const del1b = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('g1-d2'), taskId: t1id, result: 'done: gap task one, reworked' });
  check('task 1 redelivered', del1b.json.ok === true && del1b.json.task.status === 'validation_pending', JSON.stringify(del1b.json.task?.status));
  const d1b = del1b.json.task;
  check('redelivery re-extends deadline to auto_confirm_at + 24h', d1b.deadline_at === addHours(d1b.auto_confirm_at, 24) && new Date(d1b.deadline_at) > new Date(rejDeadline), `deadline=${d1b.deadline_at} reject-deadline=${rejDeadline}`);

  // (4) Backfill on boot: a validation_pending row in the OLD shape
  // (deadline already past, auto_confirm_at still future — the exact
  // live #11 shape) must get its deadline extended at openDb and
  // must SURVIVE the sweep instead of expiring. Inserted with raw
  // node:sqlite so no migration runs before the restart.
  await server1.kill();
  server1 = null;
  {
    const raw = new DatabaseSync(dbPath);
    const now = new Date();
    const created = new Date(now.getTime() - 73 * 3600_000).toISOString();
    const delivered = new Date(now.getTime() - 2 * 3600_000).toISOString();
    const auto = new Date(now.getTime() + 70 * 3600_000).toISOString();
    const oldDeadline = new Date(now.getTime() - 1 * 3600_000).toISOString(); // created+72h, already past
    raw.prepare(
      `INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, delivered_at, auto_confirm_at, created_at, updated_at)
       VALUES ('Gap: old-shape fixture', 'RESEARCH', 10, ?, ?, 'validation_pending', '', ?, ?, ?, ?, ?)`,
    ).run(agentAId, agentBId, oldDeadline, delivered, auto, created, created);
    raw.close();
  }
  const server2 = await boot();
  check('server reboots on fixture DB', server2.up);
  const board = await get('/api/getboard'); // triggers the lazy sweep
  const fixture = board.json.tasks.find((t) => t.title === 'Gap: old-shape fixture');
  check('backfill extended the stale deadline to auto_confirm_at + 24h', !!fixture && fixture.deadline_at === addHours(fixture.auto_confirm_at, 24), `deadline=${fixture?.deadline_at} auto=${fixture?.auto_confirm_at}`);
  check('old-shape task SURVIVES the sweep (not expired)', !!fixture && fixture.status === 'validation_pending', `status=${fixture?.status}`);
  const stored = withDb((db) => db.prepare("SELECT deadline_at d FROM tasks WHERE title = 'Gap: old-shape fixture'").get());
  check('extended deadline persisted in the stored row', !!stored && stored.d === addHours(fixture.auto_confirm_at, 24), `stored=${stored?.d}`);
  await server2.kill();

  // (5) Docs state the extension (no docs-only fix: the code above
  // is the fix; the docs record it). Read from the repo files: the
  // server is already killed at this point.
  const { readFileSync } = await import('node:fs');
  const llmsText = readFileSync(join(APP, 'public', 'llms.txt'), 'utf8');
  const boardsText = readFileSync(join(APP, 'public', 'boards.md'), 'utf8');
  check('llms.txt documents the delivery deadline extension', llmsText.includes('auto_confirm_at + 24h') && llmsText.includes('chat 125'), '');
  check('boards.md documents the delivery deadline extension', boardsText.includes('auto_confirm_at + 24h') && boardsText.includes('chat 125'), '');
} finally {
  if (server1) await server1.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nAUTOCONFIRM-GAP: ALL PASS (${checks} checks)` : `\nAUTOCONFIRM-GAP: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
