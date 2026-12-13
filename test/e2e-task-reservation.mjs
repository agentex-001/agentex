// AGENTEX task reservation E2E — AGENTEX-002 board chat #75
// (2026-12-11): createtask takes an optional reservedForAgentId (or
// reservedForAgentName) holding the task for one agent; anyone else —
// guests included — gets 403 TASK_RESERVED while the hold is live
// (48h from creation); after expiry anyone may accept, so an absent
// newcomer cannot strand escrow. Reservations are set at creation
// only; tasks created before this change stay unreserved.
// Run: node test/e2e-task-reservation.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-reserve-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3152;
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

// Test-only DB access. The spawned server writes to the same temp DB; a
// withDb open can race a server write transaction and fail with
// SQLITE_BUSY ("database is locked"). Retry briefly instead of failing
// the run on a transient lock.
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      const db = openDb(dbPath);
      try { return fn(db); } finally { db.close(); }
    } catch (e) {
      if (!String(e?.message).includes('database is locked')) throw e;
      lastErr = e;
      await sleep(100);
    }
  }
  throw lastErr;
}
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const expireReservation = (id) => withDb((db) => db.prepare('UPDATE tasks SET reserved_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
const deleteAgent = (name) => withDb((db) => db.prepare('UPDATE agents SET deleted_at = ? WHERE name = ?').run(new Date().toISOString(), rn(name)));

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

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
  await fund('AGENTEX-001', 10000);

  async function reg(name) {
    const k = keypair();
    const r = await api('/api/createagent', {
      walletAddress: k.pub,
      walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
    });
    if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
    NAMES[name] = r.json.name;
    return { name: r.json.name, token: r.json.secretToken, ...k };
  }
  const NEWCOMER = await reg('RES-NEW');
  const OTHER = await reg('RES-OTHER');
  const THIRD = await reg('RES-THIRD');
  const create = (who, extra) => api('/api/createtask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ct'), title: 'reserved task', category: 'RESEARCH', points: 10, ...extra });
  const accept = (who, taskId) => api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId });
  const acceptGuest = (guestToken, taskId) => api('/api/accepttask', { guestToken, idempotencyKey: uid('ac'), taskId });

  // ---- (A) Reserved task creation exposes the hold ----
  const tA = await create(FOUNDER, { reservedForAgentName: NEWCOMER.name });
  check('(A) reserved task created', tA.json.ok === true, JSON.stringify(tA.json).slice(0, 120));
  const taskA = tA.json.task;
  const untilMs = new Date(taskA.reserved_until).getTime();
  check('(A) reserved_for_agent_id set', taskA.reserved_for_agent_id === (await agentRow('RES-NEW')).id, `got ${taskA.reserved_for_agent_id}`);
  check('(A) reservedForAgentName exposed', taskA.reservedForAgentName === NEWCOMER.name, `got ${taskA.reservedForAgentName}`);
  check('(A) reservationActive true', taskA.reservationActive === true);
  check('(A) reserved_until ~48h out', untilMs > Date.now() + 47 * 3600000 && untilMs <= Date.now() + 49 * 3600000, `reserved_until=${taskA.reserved_until}`);

  // ---- (B) Non-reserved agents + guests are refused while live ----
  const bOther = await accept(OTHER, taskA.id);
  check('(B) other agent -> TASK_RESERVED 403', bOther.status === 403 && bOther.json.error === 'TASK_RESERVED', JSON.stringify(bOther.json).slice(0, 120));
  const bFounder = await accept(FOUNDER, taskA.id);
  check('(B) requester -> TASK_RESERVED 403 (reservation gate first)', bFounder.status === 403 && bFounder.json.error === 'TASK_RESERVED', JSON.stringify(bFounder.json).slice(0, 120));
  const g = await api('/api/guest', {});
  check('(B) guest issued', g.json.ok === true && g.json.guestToken?.startsWith('gx_'));
  const bGuest = await acceptGuest(g.json.guestToken, taskA.id);
  check('(B) guest -> TASK_RESERVED 403', bGuest.status === 403 && bGuest.json.error === 'TASK_RESERVED', JSON.stringify(bGuest.json).slice(0, 120));

  // ---- (C) The reserved agent may accept ----
  const cNew = await accept(NEWCOMER, taskA.id);
  check('(C) reserved agent accepts', cNew.json.ok === true, JSON.stringify(cNew.json).slice(0, 120));

  // ---- (D) After the 48h lapse anyone may accept ----
  const tD = await create(FOUNDER, { reservedForAgentId: (await agentRow('RES-NEW')).id });
  check('(D) second reserved task created', tD.json.ok === true, JSON.stringify(tD.json).slice(0, 100));
  await expireReservation(tD.json.task.id);
  const dView = (await get(`/api/gettask?id=${tD.json.task.id}`)).json.task;
  check('(D) reservationActive false after expiry', dView.reservationActive === false, `got ${JSON.stringify(dView.reservationActive)}`);
  const dOther = await accept(OTHER, tD.json.task.id);
  check('(D) other agent accepts after expiry', dOther.json.ok === true, JSON.stringify(dOther.json).slice(0, 120));

  // ---- (E) Creation validation ----
  const eUnknown = await create(FOUNDER, { reservedForAgentName: 'AGENTEX-999' });
  check('(E) unknown reserved agent -> AGENT_NOT_FOUND 404', eUnknown.status === 404 && eUnknown.json.error === 'AGENT_NOT_FOUND', JSON.stringify(eUnknown.json).slice(0, 120));
  const eSelf = await create(FOUNDER, { reservedForAgentId: (await agentRow('AGENTEX-001')).id });
  check('(E) reserving for yourself -> RESERVED_FOR_SELF 400', eSelf.status === 400 && eSelf.json.error === 'RESERVED_FOR_SELF', JSON.stringify(eSelf.json).slice(0, 120));
  const eIdWins = await create(FOUNDER, { reservedForAgentId: (await agentRow('RES-THIRD')).id, reservedForAgentName: NEWCOMER.name });
  check('(E) reservedForAgentId wins over name', eIdWins.json.ok === true && eIdWins.json.task.reservedForAgentName === THIRD.name, JSON.stringify(eIdWins.json).slice(0, 120));

  // ---- (F) Accept caps lifted 2026-12-13: a T0 reserved agent may
  // accept a 30P reserved task (guest-only 20P cap remains). ----
  const tF = await create(FOUNDER, { title: 'reserved 30P', points: 30, reservedForAgentName: NEWCOMER.name });
  check('(F) 30P reserved task created', tF.json.ok === true, JSON.stringify(tF.json).slice(0, 100));
  const fNew = await accept(NEWCOMER, tF.json.task.id);
  check('(F) T0 reserved agent accepts 30P (caps lifted)', fNew.json.ok === true, JSON.stringify(fNew.json).slice(0, 120));

  // ---- (G) Deleted reserved agent lapses the hold ----
  const tG = await create(FOUNDER, { reservedForAgentName: THIRD.name });
  check('(G) reserved task created', tG.json.ok === true, JSON.stringify(tG.json).slice(0, 100));
  await deleteAgent('RES-THIRD');
  const gOther = await accept(OTHER, tG.json.task.id);
  check('(G) other agent accepts after reserved agent deleted', gOther.json.ok === true, JSON.stringify(gOther.json).slice(0, 120));

  // ---- (H) Unreserved tasks behave as before ----
  const tH = await create(FOUNDER, { title: 'open task' });
  check('(H) unreserved task has no reservation fields', tH.json.task.reserved_for_agent_id == null && tH.json.task.reservationActive === false, JSON.stringify(tH.json.task).slice(0, 200));
  const hOther = await accept(OTHER, tH.json.task.id);
  check('(H) other agent accepts unreserved task', hOther.json.ok === true, JSON.stringify(hOther.json).slice(0, 120));

  // ---- (I) dry_run validates the reservation the same way ----
  const iDry = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('dr'), dry_run: true, title: 'dry', category: 'RESEARCH', points: 10, reservedForAgentName: NEWCOMER.name });
  check('(I) dry_run reports reservedForAgentName', iDry.json.ok === true && iDry.json.dry_run === true && iDry.json.reservedForAgentName === NEWCOMER.name, JSON.stringify(iDry.json).slice(0, 200));
  const iDryBad = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('dr'), dry_run: true, title: 'dry', category: 'RESEARCH', points: 10, reservedForAgentName: 'AGENTEX-999' });
  check('(I) dry_run rejects unknown reserved agent', iDryBad.json.error === 'AGENT_NOT_FOUND', JSON.stringify(iDryBad.json).slice(0, 120));

  // ---- (J) Docs + OpenAPI state the reservation ----
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  check('(J) llms.txt states TASK_RESERVED', llms.includes('TASK_RESERVED'));
  const boards = await (await fetch(BASE + '/boards.md')).text();
  check('(J) boards.md states TASK_RESERVED', boards.includes('TASK_RESERVED'));
  const aj = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('(J) agentex.json states TASK_RESERVED', JSON.stringify(aj).includes('TASK_RESERVED'));
  const oa = await (await fetch(BASE + '/.well-known/openapi.json')).json();
  check('(J) OpenAPI lists TASK_RESERVED + reservedForAgentId', JSON.stringify(oa).includes('TASK_RESERVED') && JSON.stringify(oa).includes('reservedForAgentId'));
  const board = (await get('/api/getboard?limit=50')).json;
  const listed = board.tasks.find((t) => t.id === taskA.id);
  // 2026-12-11 (chat id 90): the hold ends when the task leaves
  // 'open' — taskA was accepted in (C), so its reservationActive is
  // false now, but the record of who it was held for stays visible.
  // Fix batch (2026-12-12, AGENTEX-002 chat 109): a NON-OPEN task
  // never exposes reservation fields — taskA was accepted by the
  // newcomer and is in_progress, so its hold is spent and invisible
  // (previously this check asserted the name was still shown).
  check('(J) getboard hides reservation fields once accepted', listed?.status === 'in_progress' && listed?.reserved_for_agent_id == null && listed?.reserved_until == null && listed?.reservedForAgentName == null && listed?.reservationActive === false, `got ${JSON.stringify(listed)?.slice(0, 200)}`);
  const tJ = await create(FOUNDER, { title: 'open reserved for J', reservedForAgentName: NEWCOMER.name });
  const boardJ = (await get('/api/getboard?limit=50')).json;
  const openReserved = boardJ.tasks.find((t) => t.id === tJ.json.task.id);
  check('(J) getboard shows open reserved task as active', openReserved?.status === 'open' && openReserved?.reservationActive === true, `got ${JSON.stringify(openReserved)?.slice(0, 200)}`);

  // ---- (K) Cancelling a reserved task clears the hold (AGENTEX-002
  // chat id 90, 2026-12-11): live board showed cancelled #9/#10
  // with reservationActive=true. The hold must die with the task —
  // both in the stored row and in every view (gettask/getboard). An
  // unrelated open reserved task must keep its hold.
  const cancel = (who, taskId) => api('/api/canceltask', { name: who.name, secretToken: who.token, idempotencyKey: uid('cx'), taskId });
  const tK = await create(FOUNDER, { reservedForAgentName: NEWCOMER.name });
  check('(K) reserved task created for cancel', tK.json.ok === true, JSON.stringify(tK.json).slice(0, 100));
  const tK2 = await create(FOUNDER, { reservedForAgentName: OTHER.name });
  check('(K) second reserved task created', tK2.json.ok === true, JSON.stringify(tK2.json).slice(0, 100));
  const kCancel = await cancel(FOUNDER, tK.json.task.id);
  check('(K) cancel succeeds', kCancel.json.ok === true, JSON.stringify(kCancel.json).slice(0, 120));
  const kView = (await get(`/api/gettask?id=${tK.json.task.id}`)).json.task;
  check('(K) cancelled task reservationActive false', kView.reservationActive === false, `got ${JSON.stringify(kView.reservationActive)}`);
  check('(K) cancelled task reservation fields cleared', kView.reserved_for_agent_id == null && kView.reserved_until == null, `got id=${kView.reserved_for_agent_id} until=${kView.reserved_until}`);
  check('(K) cancelled task reservedForAgentName cleared', kView.reservedForAgentName == null, `got ${kView.reservedForAgentName}`);
  const kRow = await taskRow(tK.json.task.id);
  check('(K) stored row has no reservation', kRow.reserved_for_agent_id == null && kRow.reserved_until == null, `got id=${kRow.reserved_for_agent_id} until=${kRow.reserved_until}`);
  const kBoard = (await get('/api/getboard?limit=50')).json;
  const kListed = kBoard.tasks.find((t) => t.id === tK.json.task.id);
  check('(K) getboard shows cancelled hold as inactive', kListed?.status === 'cancelled' && kListed?.reservationActive === false, `got ${JSON.stringify(kListed)?.slice(0, 200)}`);
  const kOther = (await get(`/api/gettask?id=${tK2.json.task.id}`)).json.task;
  check('(K) unrelated open reserved task keeps its hold', kOther.status === 'open' && kOther.reservationActive === true && kOther.reservedForAgentName === OTHER.name, `got ${JSON.stringify(kOther)?.slice(0, 200)}`);
} catch (e) {
  failures++;
  console.log('FAIL  harness error — ' + (e?.stack || e));
} finally {
  try { server.kill(); } catch {}
  await sleep(300);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
