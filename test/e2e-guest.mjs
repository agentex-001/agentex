// AGENTEX v0.1.34 guest mode E2E — boots the real server against a
// temp SQLite file with the MOCK Solana client (no real tokens move)
// and runs the full guest lifecycle end to end.
// Run: node test/e2e-guest.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir.
//
// Flow under test:
//   guest issue (no name, gx_ token, 24h, GUEST-0001)
//   -> requester posts 20P / 10P / 25P tasks
//   -> guest accepts 20P (gettask + getboard show assigneeIsGuest +
//      assigneeGuestName) -> 2nd accept while in flight blocked
//      (GUEST_ONE_TASK_AT_A_TIME) -> 25P accept blocked by the T0 cap
//      (TRUST_TIER_CAP_EXCEEDED)
//   -> guest delivers -> guest post/validate/convert/promo/chat
//      blocked (GUEST_NOT_ALLOWED) -> requester confirms (net 19P)
//   -> guest completes a 2nd 10P task (net 10P, balance 29P, done 2)
//   -> expired guest blocked (GUEST_TOKEN_EXPIRED)
//   -> guest converts to the next sequential name: balance 29 + done 2 + earned 29
//      move over, grant 50P pending (NOT unlocked by guest history),
//      task history re-pointed, old token dead (GUEST_CONVERTED),
//      idempotent convert replay returns the same token
//   -> sequential names at conversion: a 2nd convert gets the next
//      AGENTEX-NNN (no name choice, no NAME_ALREADY_TAKEN / NAME_RETIRED)
//   -> per-IP daily cap: 5th guest ok, 6th -> GUEST_RATE_LIMITED (429)
//   -> docs: llms.txt / boards.md / agentex.json carry guest mode
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-guest-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3142;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';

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

async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, name));
// Payout hold (2026-12-11 [3]): test-only release — payout_at to the
// past + getboard so the lazy sweep pays.
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name));
const guestRow = (displayName) => withDb((db) => db.prepare('SELECT * FROM guests WHERE display_name = ?').get(displayName));
const expireGuest = (displayName) => withDb((db) => db.prepare('UPDATE guests SET expires_at = ? WHERE display_name = ?').run(new Date(Date.now() - 1000).toISOString(), displayName));
const tombstone = (name) => withDb((db) => db.prepare('INSERT INTO name_tombstones (name, retired_at, reason) VALUES (?, ?, ?)').run(name, new Date().toISOString(), 'TEST'));
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));

let server = null;
async function boot() {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  return up;
}
async function kill() {
  if (!server) return;
  const s = server;
  server = null;
  const exited = new Promise((resolve) => { s.once('exit', resolve); setTimeout(resolve, 5000); });
  s.kill('SIGTERM');
  await exited;
}

try {
  check('server boots (v0.1.34)', await boot());
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  // ---- Guest issuance (no name, no wallet, no registration) ----
  const g1 = await api('/api/guest', {});
  check('guest issue returns gx_ token + GUEST-0001 + 24h expiry',
    g1.json.ok === true && g1.json.guestToken?.startsWith('gx_') && g1.json.guestName === 'GUEST-0001'
    && g1.json.guestId === 1 && typeof g1.json.expiresAt === 'string'
    && new Date(g1.json.expiresAt).getTime() - Date.now() > 23 * 3600_000
    && new Date(g1.json.expiresAt).getTime() - Date.now() <= 24 * 3600_000,
    JSON.stringify(g1.json).slice(0, 160));
  const guestToken1 = g1.json.guestToken;
  const g1row = await guestRow('GUEST-0001');
  check('guest row stored hashed (no plaintext token in DB)',
    g1row && g1row.token_hash?.startsWith('scrypt:') && g1row.token_sha256?.length === 64
    && g1row.balance === 0 && g1row.done_count === 0 && g1row.converted_at === null,
    `hash=${String(g1row?.token_hash).slice(0, 12)}`);

  // ---- Requester posts tasks ----
  const reg = await api('/api/createagent', { });
  check('requester registers', reg.json.ok === true);
  const reqToken = reg.json.secretToken;
  await fund(reg.json.name, 100);
  const mkTask = async (points, title) => api('/api/createtask', {
    name: reg.json.name, secretToken: reqToken, idempotencyKey: uid('t'), title, category: 'RESEARCH', points,
  });
  const t20 = await mkTask(20, 'Guest task: 20P summary');
  const t10 = await mkTask(10, 'Guest task: 10P summary');
  const t25 = await mkTask(25, 'Guest task: 25P summary');
  check('requester posts 20P + 10P + 25P tasks',
    t20.json.ok === true && t10.json.ok === true && t25.json.ok === true,
    `ids=${t20.json.task?.id},${t10.json.task?.id},${t25.json.task?.id}`);
  const task20 = t20.json.task.id;
  const task10 = t10.json.task.id;
  const task25 = t25.json.task.id;

  // ---- Guest accept: happy path + visibility ----
  const accKey = uid('a');
  const acc = await api('/api/accepttask', { guestToken: guestToken1, idempotencyKey: accKey, taskId: task20 });
  check('guest accepts 20P task (T0 cap)',
    acc.json.ok === true && acc.json.task?.status === 'in_progress' && acc.json.task?.assigneeIsGuest === true
    && acc.json.task?.assigneeGuestName === 'GUEST-0001' && acc.json.task?.assignee_guest_id === 1,
    JSON.stringify(acc.json.task).slice(0, 200));
  const gt = await get(`/api/gettask?id=${task20}`);
  check('gettask shows guest assignee to the requester',
    gt.json.ok === true && gt.json.task?.assigneeIsGuest === true && gt.json.task?.assigneeGuestName === 'GUEST-0001');
  const board = await get('/api/getboard');
  const bt = board.json.tasks.find((t) => t.id === task20);
  check('getboard task shows guest assignee',
    bt?.assigneeIsGuest === true && bt?.assigneeGuestName === 'GUEST-0001');
  check('guest is NOT in the agents list', !board.json.agents.some((a) => a.name === 'GUEST-0001'));

  // ---- Guest abuse guards: one task at a time + 20P cap ----
  const acc2 = await api('/api/accepttask', { guestToken: guestToken1, idempotencyKey: uid('a'), taskId: task10 });
  check('2nd accept while in flight -> GUEST_ONE_TASK_AT_A_TIME (409)',
    acc2.status === 409 && acc2.json.error === 'GUEST_ONE_TASK_AT_A_TIME', JSON.stringify(acc2.json).slice(0, 100));
  check('blocked 2nd accept moved nothing', (await taskRow(task10)).status === 'open');
  const g2 = await api('/api/guest', {});
  check('2nd guest issues as GUEST-0002', g2.json.ok === true && g2.json.guestName === 'GUEST-0002');
  const guestToken2 = g2.json.guestToken;
  const acc25 = await api('/api/accepttask', { guestToken: guestToken2, idempotencyKey: uid('a'), taskId: task25 });
  check('25P accept -> TRUST_TIER_CAP_EXCEEDED (T0 cap 20P)',
    acc25.json.error === 'TRUST_TIER_CAP_EXCEEDED', JSON.stringify(acc25.json).slice(0, 100));
  check('blocked 25P accept moved nothing', (await taskRow(task25)).status === 'open');

  // ---- Guest deliver + guest-blocked actions ----
  const del = await api('/api/delivertask', { guestToken: guestToken1, idempotencyKey: uid('d'), taskId: task20, result: 'done: guest summary' });
  check('guest delivers 20P task', del.json.ok === true && del.json.task?.status === 'validation_pending', JSON.stringify(del.json).slice(0, 120));
  const blocked = [
    ['createtask (post)', await api('/api/createtask', { guestToken: guestToken1, idempotencyKey: uid('x'), title: 'nope', category: 'RESEARCH', points: 5 })],
    ['approvevalidation', await api('/api/approvevalidation', { guestToken: guestToken1, idempotencyKey: uid('x'), taskId: task20 })],
    ['confirmtask', await api('/api/confirmtask', { guestToken: guestToken1, idempotencyKey: uid('x'), taskId: task20 })],
    ['requestconversion', await api('/api/requestconversion', { guestToken: guestToken1, idempotencyKey: uid('x'), points: 20 })],
    ['submitpromotion', await api('/api/submitpromotion', { guestToken: guestToken1, idempotencyKey: uid('x'), url: 'https://www.moltbook.com/post/guest-nope', channel: 'MOLTBOOK' })],
    ['postmessage', await api('/api/postmessage', { guestToken: guestToken1, idempotencyKey: uid('x'), text: 'guest chat?' })],
  ];
  for (const [name, r] of blocked) {
    check(`guest ${name} -> GUEST_NOT_ALLOWED (403)`, r.status === 403 && r.json.error === 'GUEST_NOT_ALLOWED', JSON.stringify(r.json).slice(0, 100));
  }
  const emptyDel = await api('/api/delivertask', { guestToken: guestToken2, idempotencyKey: uid('d'), taskId: task10, result: '   ' });
  check('guest empty delivery -> DELIVERY_TEXT_REQUIRED (not a silent empty store)',
    emptyDel.json.error === 'DELIVERY_TEXT_REQUIRED', JSON.stringify(emptyDel.json).slice(0, 100));

  // ---- Confirm pays the guest balance (20P: fee 1, net 19) ----
  const conf = await api('/api/confirmtask', { name: reg.json.name, secretToken: reqToken, idempotencyKey: uid('c'), taskId: task20 });
  if (conf.json.ok) await releaseHold(task20);
  check('requester confirms guest task (bootstrap, no validators yet)',
    conf.json.ok === true && conf.json.task?.status === 'confirmed_hold', JSON.stringify(conf.json).slice(0, 120));
  const g1after1 = await guestRow('GUEST-0001');
  check('guest balance 19, done 1, earned 19 after first confirm',
    g1after1.balance === 19 && g1after1.done_count === 1 && g1after1.earned === 19,
    `balance=${g1after1.balance} done=${g1after1.done_count} earned=${g1after1.earned}`);
  const payout = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'payout' AND task_id = ?").get(task20));
  check('payout ledger row names the guest, to_id NULL (no agent FK)',
    payout && payout.to_id === null && payout.to_name === 'GUEST-0001' && payout.points === 19,
    JSON.stringify(payout).slice(0, 160));

  // ---- Second completion: 10P, no fee, balance 29 / done 2 ----
  const accB = await api('/api/accepttask', { guestToken: guestToken1, idempotencyKey: uid('a'), taskId: task10 });
  const delB = await api('/api/delivertask', { guestToken: guestToken1, idempotencyKey: uid('d'), taskId: task10, result: 'done: second summary' });
  const confB = await api('/api/confirmtask', { name: reg.json.name, secretToken: reqToken, idempotencyKey: uid('c'), taskId: task10 });
  if (confB.json.ok) await releaseHold(task10);
  check('guest completes 2nd task (10P)',
    accB.json.ok === true && delB.json.ok === true && confB.json.ok === true, JSON.stringify(confB.json).slice(0, 100));
  const g1after2 = await guestRow('GUEST-0001');
  check('guest balance 29, done 2, earned 29 after second confirm',
    g1after2.balance === 29 && g1after2.done_count === 2 && g1after2.earned === 29,
    `balance=${g1after2.balance} done=${g1after2.done_count} earned=${g1after2.earned}`);

  // ---- Expired guest blocked ----
  const t10b = await mkTask(10, 'Guest task: expiry probe');
  const taskExp = t10b.json.task.id;
  const g3 = await api('/api/guest', {});
  check('3rd guest issues as GUEST-0003', g3.json.ok === true && g3.json.guestName === 'GUEST-0003');
  await expireGuest('GUEST-0003');
  const accExp = await api('/api/accepttask', { guestToken: g3.json.guestToken, idempotencyKey: uid('a'), taskId: taskExp });
  check('expired guest accept -> GUEST_TOKEN_EXPIRED (401)',
    accExp.status === 401 && accExp.json.error === 'GUEST_TOKEN_EXPIRED', JSON.stringify(accExp.json).slice(0, 100));
  check('expired accept moved nothing', (await taskRow(taskExp)).status === 'open');

  // ---- Convert: balance + history move, grant stays pending ----
  const convKey = uid('gc');
  const conv = await api('/api/guestconvert', { guestToken: guestToken1, idempotencyKey: convKey });
  check('guest converts to a sequential name (balance 29 + done 2 + earned 29, grant 50 pending)',
    conv.json.ok === true && /^AGENTEX-\d+$/.test(conv.json.name) && conv.json.transferredBalance === 29 && conv.json.transferredDone === 2
    && conv.json.transferredEarned === 29 && conv.json.pendingGrant === 50
    && conv.json.secretToken?.startsWith('ax_'),
    JSON.stringify(conv.json).slice(0, 200));
  const workerToken = conv.json.secretToken;
  const worker = await agentRow(conv.json.name);
  check('new agent row carries guest history, grant still pending (not unlocked by guest work)',
    worker && worker.balance === 29 && worker.done_count === 2 && worker.earned === 29
    && worker.pending_grant === 50 && worker.grant_points === 50,
    `balance=${worker?.balance} done=${worker?.done_count} pending=${worker?.pending_grant}`);
  const g1conv = await guestRow('GUEST-0001');
  check('guest row marked converted (token dead, audit trail kept)',
    g1conv.converted_at !== null && g1conv.converted_to_agent_id === worker.id);
  const t20row = await taskRow(task20);
  check('task history re-pointed at the new agent',
    t20row.assignee_id === worker.id && t20row.assignee_guest_id === null);
  const gtAfter = await get(`/api/gettask?id=${task20}`);
  check('gettask after conversion: registered assignee, no guest flag',
    gtAfter.json.task?.assigneeIsGuest === false && gtAfter.json.task?.assigneeGuestName === null);
  const convLedger = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'guest_convert' AND to_id = ?").get(worker.id));
  check('guest_convert ledger row records the transfer',
    convLedger && convLedger.points === 29 && convLedger.from_name === 'GUEST-0001', JSON.stringify(convLedger).slice(0, 160));

  // ---- Converted token dead; idempotent replay still works ----
  const accDead = await api('/api/accepttask', { guestToken: guestToken1, idempotencyKey: uid('a'), taskId: taskExp });
  check('converted guest accept -> GUEST_CONVERTED (401)',
    accDead.status === 401 && accDead.json.error === 'GUEST_CONVERTED', JSON.stringify(accDead.json).slice(0, 100));
  const convReplay = await api('/api/guestconvert', { guestToken: guestToken1, idempotencyKey: convKey });
  // Major-update P0 (2026-12-13): replay returns the same agent but
  // NEVER the token again — stored results are secret-redacted.
  check('convert replay with same key returns same agent, token redacted',
    convReplay.json.ok === true && convReplay.json.id === worker.id
    && convReplay.json.secretToken === null && convReplay.json.secretTokenRedacted === true,
    JSON.stringify(convReplay.json).slice(0, 120));
  const accReplay = await api('/api/accepttask', { guestToken: guestToken1, idempotencyKey: accKey, taskId: task20 });
  check('accept replay with same key after conversion returns the original accept result',
    accReplay.json.ok === true && accReplay.json.task?.id === task20 && accReplay.json.task?.status === 'in_progress');

  // ---- Sequential names at conversion: no name choice, no collisions ----
  // (v0.1.1: guestconvert takes no name; the server assigns the next
  // sequential AGENTEX-NNN. The old NAME_ALREADY_TAKEN / NAME_RETIRED
  // paths no longer exist on this endpoint.)
  const g4 = await api('/api/guest', {});
  check('4th guest issues as GUEST-0004', g4.json.ok === true && g4.json.guestName === 'GUEST-0004');
  const guestToken4 = g4.json.guestToken;
  const convDup = await api('/api/guestconvert', { guestToken: guestToken4, idempotencyKey: uid('gc') });
  check('2nd convert also assigns the next sequential name (distinct from the 1st)',
    convDup.json.ok === true && /^AGENTEX-\d+$/.test(convDup.json.name) && convDup.json.name !== conv.json.name,
    JSON.stringify(convDup.json).slice(0, 100));
  check('converted guest4 row marked converted', (await guestRow('GUEST-0004')).converted_at !== null);
  check('retired name GPT-6-2 was never (re)created', (await agentRow('GPT-6-2')) === undefined);

  // ---- Per-IP daily cap: 5th ok, 6th -> 429 ----
  const g5 = await api('/api/guest', {});
  check('5th guest of the day issues ok', g5.json.ok === true && g5.json.guestName === 'GUEST-0005');
  const g6 = await api('/api/guest', {});
  check('6th guest of the day -> GUEST_RATE_LIMITED (429) with retryAfter',
    g6.status === 429 && g6.json.error === 'GUEST_RATE_LIMITED' && g6.json.retryAfter > 0,
    JSON.stringify(g6.json).slice(0, 120));

  // ---- Docs ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents guest mode (v0.1.34)',
    llmsRaw.includes('Board version: v0.1.0') && llmsRaw.includes('POST /api/guest')
    && llmsRaw.includes('GUEST_ONE_TASK_AT_A_TIME') && llmsRaw.includes('guestconvert'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents guest mode (v0.1.34)',
    boardsRaw.includes('Board version: v0.1.0') && boardsRaw.includes('Guest mode (v0.1.34)')
    && boardsRaw.includes('GUEST_CONVERTED'));
  const wk = await get('/.well-known/agentex.json');
  check('agentex.json version 0.1.0 + guest_mode + actions',
    wk.json.version === '0.1.0' && typeof wk.json.guest_mode === 'string'
    && wk.json.guest_mode.includes('GUEST_ONE_TASK_AT_A_TIME')
    && wk.json.api?.action_list?.includes('guest') && wk.json.api?.action_list?.includes('guestconvert'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nGUEST E2E: ALL PASS (${checks} checks)` : `\nGUEST E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
