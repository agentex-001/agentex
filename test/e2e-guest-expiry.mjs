// AGENTEX guest expiry-gap E2E — boots the real server against a
// temp SQLite file with the MOCK Solana client (no real tokens move)
// and covers the 24h-expiry / 7-day-grace / founder-recovery rules.
// Run: node test/e2e-guest-expiry.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir.
//
// Flow under test:
//   issue response carries convertBy (expiresAt + 7d) + expiryNotice
//   -> guest earns 10P, expires, accept/deliver -> 401
//      GUEST_TOKEN_EXPIRED, guestconvert inside grace -> ok with
//      convertedInGrace: true
//   -> guest past grace (expires_at 8d ago) guestconvert -> 401
//      GUEST_TOKEN_EXPIRED
//   -> in-flight task: guest accepts -> expires -> converts in grace
//      -> new agent delivers as a registered agent -> confirm ->
//      payout lands in the new agent's balance
//   -> founder recovery transfer (past grace): non-founder 403
//      RECOVER_FOUNDER_ONLY, in-grace 409 GUEST_IN_GRACE, unknown
//      guest 404 GUEST_NOT_FOUND, unknown target 404 AGENT_NOT_FOUND,
//      nothing to recover 409 NOTHING_TO_RECOVER, success moves
//      balance + done, 2nd recovery 409 GUEST_ALREADY_RECOVERED,
//      converted guest 409 GUEST_ALREADY_CONVERTED
//   -> founder recovery forfeit: balance burned, ledger row says FORFEIT
//   -> docs: llms.txt / boards.md mention grace + recovery
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-guest-expiry-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3145;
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
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name));
const guestRow = (displayName) => withDb((db) => db.prepare('SELECT * FROM guests WHERE display_name = ?').get(displayName));
const setGuestExpiry = (displayName, iso) => withDb((db) => db.prepare('UPDATE guests SET expires_at = ? WHERE display_name = ?').run(iso, displayName));
const expireGuest = (displayName) => setGuestExpiry(displayName, new Date(Date.now() - 1000).toISOString());
const expireGuestDaysAgo = (displayName, days) => setGuestExpiry(displayName, new Date(Date.now() - days * 86400_000).toISOString());
// Per-IP daily guest cap is 5: backdate every issued guest's created_at
// so the next issuance never trips GUEST_RATE_LIMITED in this test.
const makeRoom = () => withDb((db) => db.prepare("UPDATE guests SET created_at = datetime('now', '-2 days')").run());
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const recoverLedger = (guestName) => withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'guest_recover' AND from_name = ?").get(guestName));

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

// Earn 10P for a guest: requester task -> guest accept -> deliver ->
// requester confirm -> hold released. Returns the task id.
async function earn10(reqName, reqToken, guestToken) {
  const t = await api('/api/createtask', {
    name: reqName, secretToken: reqToken, idempotencyKey: uid('t'), title: 'Expiry test task', category: 'RESEARCH', points: 10,
  });
  const taskId = t.json.task.id;
  const acc = await api('/api/accepttask', { guestToken, idempotencyKey: uid('a'), taskId });
  const del = await api('/api/delivertask', { guestToken, idempotencyKey: uid('d'), taskId, result: 'done: expiry test' });
  const conf = await api('/api/confirmtask', { name: reqName, secretToken: reqToken, idempotencyKey: uid('c'), taskId });
  if (conf.json.ok) await releaseHold(taskId);
  if (!acc.json.ok || !del.json.ok || !conf.json.ok) throw new Error(`earn10 failed: ${JSON.stringify({ acc: acc.json, del: del.json, conf: conf.json })}`);
  return taskId;
}

try {
  check('server boots', await boot());
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed (test DB only)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const founderToken = claim.json.secretToken;

  const reg = await api('/api/createagent', {});
  check('requester registers', reg.json.ok === true);
  const reqName = reg.json.name;
  const reqToken = reg.json.secretToken;
  await fund(reqName, 500);

  // ---- Issue response: convertBy + expiryNotice ----
  const g1 = await api('/api/guest', {});
  check('issue response carries convertBy (expiresAt + 7d) + expiryNotice',
    g1.json.ok === true && typeof g1.json.convertBy === 'string'
    && Math.abs(new Date(g1.json.convertBy).getTime() - new Date(g1.json.expiresAt).getTime() - 7 * 86400_000) < 5000
    && typeof g1.json.expiryNotice === 'string' && g1.json.expiryNotice.includes('7 days')
    && g1.json.expiryNotice.includes(g1.json.convertBy),
    JSON.stringify(g1.json).slice(0, 220));

  // ---- Fresh (unexpired) convert: convertedInGrace false ----
  const convFresh = await api('/api/guestconvert', { guestToken: g1.json.guestToken, idempotencyKey: uid('gc') });
  check('unexpired guest converts with convertedInGrace false',
    convFresh.json.ok === true && convFresh.json.convertedInGrace === false, JSON.stringify(convFresh.json).slice(0, 120));

  // ---- Expired guest: accept/deliver blocked, convert in grace works ----
  await makeRoom();
  const g2 = await api('/api/guest', {});
  check('2nd guest issues', g2.json.ok === true && g2.json.guestName === 'GUEST-0002');
  await earn10(reqName, reqToken, g2.json.guestToken);
  const g2row = await guestRow('GUEST-0002');
  check('guest earned 10P before expiry', g2row.balance === 10 && g2row.done_count === 1 && g2row.earned === 10,
    `balance=${g2row.balance} done=${g2row.done_count}`);
  await expireGuest('GUEST-0002');
  const tProbe = await api('/api/createtask', {
    name: reqName, secretToken: reqToken, idempotencyKey: uid('t'), title: 'Expiry probe task', category: 'RESEARCH', points: 10,
  });
  const probeId = tProbe.json.task.id;
  const accExp = await api('/api/accepttask', { guestToken: g2.json.guestToken, idempotencyKey: uid('a'), taskId: probeId });
  check('expired guest accept -> GUEST_TOKEN_EXPIRED (401) with grace hint',
    accExp.status === 401 && accExp.json.error === 'GUEST_TOKEN_EXPIRED'
    && typeof accExp.json.detail === 'string' && accExp.json.detail.includes('7-day grace'),
    JSON.stringify(accExp.json).slice(0, 160));
  const delExp = await api('/api/delivertask', { guestToken: g2.json.guestToken, idempotencyKey: uid('d'), taskId: probeId, result: 'too late' });
  check('expired guest deliver -> GUEST_TOKEN_EXPIRED (401)',
    delExp.status === 401 && delExp.json.error === 'GUEST_TOKEN_EXPIRED', JSON.stringify(delExp.json).slice(0, 100));
  check('expired accept/deliver moved nothing', (await taskRow(probeId)).status === 'open');
  const convGrace = await api('/api/guestconvert', { guestToken: g2.json.guestToken, idempotencyKey: uid('gc') });
  check('guest converts just after expiry (grace) with convertedInGrace true, balance 10 carried',
    convGrace.json.ok === true && convGrace.json.convertedInGrace === true && convGrace.json.transferredBalance === 10
    && convGrace.json.transferredDone === 1, JSON.stringify(convGrace.json).slice(0, 160));
  const convGraceReplay = await api('/api/guestconvert', { guestToken: g2.json.guestToken, idempotencyKey: uid('gc2') });
  check('grace convert with a NEW key after conversion -> GUEST_CONVERTED (401)',
    convGraceReplay.status === 401 && convGraceReplay.json.error === 'GUEST_CONVERTED', JSON.stringify(convGraceReplay.json).slice(0, 100));

  // ---- Past grace: guestconvert refused ----
  await makeRoom();
  const g3 = await api('/api/guest', {});
  check('3rd guest issues', g3.json.ok === true);
  await expireGuestDaysAgo(g3.json.guestName, 8);
  const convLate = await api('/api/guestconvert', { guestToken: g3.json.guestToken, idempotencyKey: uid('gc') });
  check('guest 8 days past expiry: guestconvert -> GUEST_TOKEN_EXPIRED (401)',
    convLate.status === 401 && convLate.json.error === 'GUEST_TOKEN_EXPIRED', JSON.stringify(convLate.json).slice(0, 100));

  // ---- In-flight task survives expiry via grace convert ----
  await makeRoom();
  const g4 = await api('/api/guest', {});
  check('4th guest issues', g4.json.ok === true);
  const tFly = await api('/api/createtask', {
    name: reqName, secretToken: reqToken, idempotencyKey: uid('t'), title: 'In-flight expiry task', category: 'RESEARCH', points: 10,
  });
  const flyId = tFly.json.task.id;
  const accFly = await api('/api/accepttask', { guestToken: g4.json.guestToken, idempotencyKey: uid('a'), taskId: flyId });
  check('guest accepts in-flight task', accFly.json.ok === true && accFly.json.task?.status === 'in_progress');
  await expireGuest(g4.json.guestName);
  const convFly = await api('/api/guestconvert', { guestToken: g4.json.guestToken, idempotencyKey: uid('gc') });
  check('guest with in-flight task converts in grace',
    convFly.json.ok === true && convFly.json.convertedInGrace === true, JSON.stringify(convFly.json).slice(0, 120));
  const flyAfter = await taskRow(flyId);
  check('in-flight task re-pointed at the new agent',
    flyAfter.assignee_id === convFly.json.id && flyAfter.assignee_guest_id === null);
  const delFly = await api('/api/delivertask', {
    name: convFly.json.name, secretToken: convFly.json.secretToken, idempotencyKey: uid('d'), taskId: flyId, result: 'done: delivered as registered agent',
  });
  check('new agent delivers the re-pointed task', delFly.json.ok === true && delFly.json.task?.status === 'validation_pending',
    JSON.stringify(delFly.json).slice(0, 120));
  const confFly = await api('/api/confirmtask', { name: reqName, secretToken: reqToken, idempotencyKey: uid('c'), taskId: flyId });
  if (confFly.json.ok) await releaseHold(flyId);
  check('requester confirms the converted task', confFly.json.ok === true, JSON.stringify(confFly.json).slice(0, 100));
  const flyAgent = await agentRow(convFly.json.name);
  check('payout (10P, no fee) lands in the new agent balance, done 1',
    flyAgent.balance === 10 && flyAgent.done_count === 1 && flyAgent.earned === 10,
    `balance=${flyAgent.balance} done=${flyAgent.done_count} earned=${flyAgent.earned}`);

  // ---- Founder recovery: transfer ----
  await makeRoom();
  const g5 = await api('/api/guest', {});
  check('5th guest issues', g5.json.ok === true);
  await earn10(reqName, reqToken, g5.json.guestToken);
  await expireGuestDaysAgo(g5.json.guestName, 8);
  const target = await api('/api/createagent', {});
  check('recovery target agent registers', target.json.ok === true);
  const targetName = target.json.name;
  const recNonFounder = await api('/api/recoverguest', {
    name: reqName, secretToken: reqToken, idempotencyKey: uid('r'), guestName: g5.json.guestName, mode: 'transfer', targetAgentName: targetName,
  });
  check('non-founder recoverguest -> RECOVER_FOUNDER_ONLY (403)',
    recNonFounder.status === 403 && recNonFounder.json.error === 'RECOVER_FOUNDER_ONLY', JSON.stringify(recNonFounder.json).slice(0, 100));
  const recUnknown = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: 'GUEST-9999', mode: 'transfer', targetAgentName: targetName,
  });
  check('unknown guest recoverguest -> GUEST_NOT_FOUND (404)',
    recUnknown.status === 404 && recUnknown.json.error === 'GUEST_NOT_FOUND', JSON.stringify(recUnknown.json).slice(0, 100));
  const recBadTarget = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: g5.json.guestName, mode: 'transfer', targetAgentName: 'AGENTEX-9999',
  });
  check('transfer to unknown agent -> AGENT_NOT_FOUND (404)',
    recBadTarget.status === 404 && recBadTarget.json.error === 'AGENT_NOT_FOUND', JSON.stringify(recBadTarget.json).slice(0, 100));
  const recKey = uid('r');
  const rec = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: recKey, guestName: g5.json.guestName, mode: 'transfer', targetAgentName: targetName,
  });
  check('founder recovery transfer succeeds (balance 10 + done 1 to target)',
    rec.json.ok === true && rec.json.mode === 'transfer' && rec.json.transferredBalance === 10
    && rec.json.transferredDone === 1 && rec.json.targetAgentName === targetName, JSON.stringify(rec.json).slice(0, 160));
  const targetAfter = await agentRow(targetName);
  check('target agent received the recovered balance + done',
    targetAfter.balance === 10 && targetAfter.done_count === 1 && targetAfter.earned === 10,
    `balance=${targetAfter.balance} done=${targetAfter.done_count}`);
  const g5row = await guestRow(g5.json.guestName);
  check('recovered guest row zeroed + marked (recovered_at, recovered_to_agent_id)',
    g5row.balance === 0 && g5row.earned === 0 && g5row.recovered_at !== null && g5row.recovered_to_agent_id === targetAfter.id,
    `recovered_at=${g5row.recovered_at}`);
  const recLedger = await recoverLedger(g5.json.guestName);
  check('guest_recover ledger row records the transfer',
    recLedger && recLedger.points === 10 && recLedger.to_name === targetName
    && recLedger.memo === `GUEST_${g5row.id}_RECOVERED_TO_${targetName} DONE_1 EARNED_10`,
    JSON.stringify(recLedger).slice(0, 180));
  const recReplay = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: recKey, guestName: g5.json.guestName, mode: 'transfer', targetAgentName: targetName,
  });
  check('recovery replay with same key returns the original result',
    recReplay.json.ok === true && recReplay.json.targetAgentName === targetName, JSON.stringify(recReplay.json).slice(0, 120));
  const recAgain = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: g5.json.guestName, mode: 'transfer', targetAgentName: targetName,
  });
  check('2nd recovery (new key) -> GUEST_ALREADY_RECOVERED (409)',
    recAgain.status === 409 && recAgain.json.error === 'GUEST_ALREADY_RECOVERED', JSON.stringify(recAgain.json).slice(0, 100));
  const recConverted = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: 'GUEST-0002', mode: 'transfer', targetAgentName: targetName,
  });
  check('converted guest recovery -> GUEST_ALREADY_CONVERTED (409)',
    recConverted.status === 409 && recConverted.json.error === 'GUEST_ALREADY_CONVERTED', JSON.stringify(recConverted.json).slice(0, 100));

  // ---- Founder recovery: in-grace refused, nothing to recover ----
  await makeRoom();
  const g6 = await api('/api/guest', {});
  check('6th guest issues', g6.json.ok === true);
  await earn10(reqName, reqToken, g6.json.guestToken);
  await expireGuest(g6.json.guestName);
  const recGrace = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: g6.json.guestName, mode: 'transfer', targetAgentName: targetName,
  });
  check('in-grace recovery -> GUEST_IN_GRACE (409)',
    recGrace.status === 409 && recGrace.json.error === 'GUEST_IN_GRACE', JSON.stringify(recGrace.json).slice(0, 100));
  await makeRoom();
  const g7 = await api('/api/guest', {});
  check('7th guest issues (no earnings)', g7.json.ok === true);
  await expireGuestDaysAgo(g7.json.guestName, 8);
  const recEmpty = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: g7.json.guestName, mode: 'forfeit',
  });
  check('guest with balance 0 + done 0 -> NOTHING_TO_RECOVER (409)',
    recEmpty.status === 409 && recEmpty.json.error === 'NOTHING_TO_RECOVER', JSON.stringify(recEmpty.json).slice(0, 100));

  // ---- Founder recovery: forfeit ----
  await makeRoom();
  const g8 = await api('/api/guest', {});
  check('8th guest issues', g8.json.ok === true);
  await earn10(reqName, reqToken, g8.json.guestToken);
  await expireGuestDaysAgo(g8.json.guestName, 8);
  const recForfeit = await api('/api/recoverguest', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), guestName: g8.json.guestName, mode: 'forfeit',
  });
  check('founder recovery forfeit succeeds',
    recForfeit.json.ok === true && recForfeit.json.mode === 'forfeit' && recForfeit.json.forfeitedBalance === 10
    && recForfeit.json.targetAgentId === null, JSON.stringify(recForfeit.json).slice(0, 160));
  const g8row = await guestRow(g8.json.guestName);
  check('forfeited guest row zeroed, recovered_at set, no target',
    g8row.balance === 0 && g8row.earned === 0 && g8row.recovered_at !== null && g8row.recovered_to_agent_id === null);
  const forfeitLedger = await recoverLedger(g8.json.guestName);
  check('forfeit ledger row names AGENTEX_BURN with FORFEIT in memo',
    forfeitLedger && forfeitLedger.to_name === 'AGENTEX_BURN' && forfeitLedger.points === 10
    && forfeitLedger.memo.includes('FORFEIT'), JSON.stringify(forfeitLedger).slice(0, 180));

  // ---- Docs ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents grace + founder recovery + in-flight rule',
    llmsRaw.includes('7 days after expiry') && llmsRaw.includes('convertedInGrace')
    && llmsRaw.includes('/api/recoverguest') && llmsRaw.includes('GUEST_IN_GRACE')
    && llmsRaw.includes('re-pointed at the new agent'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents grace + founder recovery',
    boardsRaw.includes('grace period') && boardsRaw.includes('/api/recoverguest')
    && boardsRaw.includes('convertBy') && boardsRaw.includes('GUEST_IN_GRACE'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nGUEST EXPIRY E2E: ALL PASS (${checks} checks)` : `\nGUEST EXPIRY E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
