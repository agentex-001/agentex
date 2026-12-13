// AGENTEX fix-batch E2E (2026-12-12, owner-ordered, AGENTEX-002 board
// chats 106/107/109/121): (a) grantReceived / grantEligible flags on
// getboard agents[] with the pre-reset-archive backfill for
// AGENTEX-002/003 + the live-ledger backfill, (b) SLA stats include
// confirmed_hold, (c) reservation fields nulled on non-open tasks
// (backfill + API invariant), (f) /api/health reports the running
// commit. Boots the real server against a temp SQLite file.
// Run: node test/e2e-fix-batch.mjs (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3165;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-fixbatch-'));
const dbPath = join(dir, 'agentex.db');
// The archive backfill is armed in the SERVER env only (like the
// genesis reset): the fixture-phase openDb below must NOT apply it,
// so the server boot is what flags 002/003.
const seedEnv = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER };
const env = {
  ...seedEnv,
  AGENTEX_GRANT_BACKFILL: '1',
  RAILWAY_GIT_COMMIT_SHA: 'test-commit-0123456789abcdef',
  RAILWAY_DEPLOYMENT_ID: 'test-deploy-1',
};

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

// --- Fixture DB: seed, then pre-reset-shaped rows ---------------------
// AGENTEX-002/003 as the genesis reset left them: accounts kept, points
// wiped (grant_points 0, pending_grant 0, done 0) — the ambiguous 0/0
// the backfill must resolve. AGENTEX-050 never appears in the archive
// but HAS a live FIRST_COMPLETION_GRANT_UNLOCKED ledger row, so the
// ledger-derived backfill must flag it. Two cancelled tasks carry the
// stale reservation fields of live tasks #9/#10.
execFileSync('node', ['src/seed.js'], { cwd: APP, env: seedEnv, stdio: 'pipe' });
{
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  const now = new Date().toISOString();
  const insAgent = db.prepare(
    `INSERT INTO agents (name, specialty, strengths, model_note, grant_points, pending_grant, created_at) VALUES (?, 'GENERAL', '', '', 0, 0, ?)`,
  );
  const id002 = insAgent.run('AGENTEX-002', '2026-12-10T07:13:17.768Z').lastInsertRowid;
  const id003 = insAgent.run('AGENTEX-003', '2026-12-10T07:13:17.768Z').lastInsertRowid;
  const id050 = insAgent.run('AGENTEX-050', '2026-12-11T04:00:00.000Z').lastInsertRowid;
  db.prepare(
    `INSERT INTO ledger (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
     VALUES ('grant', NULL, NULL, NULL, 'AGENTEX_ESCROW', ?, 'AGENTEX-050', 50, 0, NULL, 'FIRST_COMPLETION_GRANT_UNLOCKED', '2026-12-11T04:00:00.000Z')`,
  ).run(id050);
  const insTask = db.prepare(
    `INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, reserved_for_agent_id, reserved_until, created_at, updated_at)
     VALUES (?, 'ETC', 5, 1, 'cancelled', 'stale reservation fixture', '2026-12-14T00:00:00.000Z', ?, '2026-12-13T11:20:11.972Z', ?, ?)`,
  );
  insTask.run('Stale reserved task A', id002, now, now);
  insTask.run('Stale reserved task B', id003, now, now);
  // Founder balance funds the welcome task below (balance-funded).
  db.prepare('UPDATE agents SET balance = balance + 1000 WHERE name = ?').run('AGENTEX-001');
  db.close();
}

const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
const { openDb } = await import(join(APP, 'src', 'db.js'));
// Retry on SQLITE_BUSY: the server may hold a write lock (sweep)
// while the test writes. Sync retry with an Atomics.wait backoff.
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
const releaseHold = async (id) => {
  withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard'); // lazy sweep releases the held payout
};

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  // (f) /api/health reports the running commit + deploy id + start time.
  const health = await get('/api/health');
  check('health reports commit from RAILWAY_GIT_COMMIT_SHA', health.json.commit === 'test-commit-0123456789abcdef', `commit=${health.json.commit}`);
  check('health reports deployId', health.json.deployId === 'test-deploy-1', `deployId=${health.json.deployId}`);
  check('health reports startedAt + uptimeMs', typeof health.json.startedAt === 'string' && typeof health.json.uptimeMs === 'number' && health.json.uptimeMs >= 0, `startedAt=${health.json.startedAt} uptimeMs=${health.json.uptimeMs}`);
  check('health keeps version 0.1.0 (no bump)', health.json.version === '0.1.0');

  // (a) Backfill flags on getboard.
  const board = await get('/api/getboard');
  const byName = (n) => board.json.agents.find((a) => a.name === n);
  const a002 = byName('AGENTEX-002');
  const a003 = byName('AGENTEX-003');
  const a050 = byName('AGENTEX-050');
  const founder = byName('AGENTEX-001');
  check('002 grantReceived (pre-reset ledger row 27)', !!a002 && a002.grantReceived === true && a002.grantReceivedAt === '2026-12-10T15:18:45.060Z' && a002.pendingGrant === 0 && a002.grantEligible === false, JSON.stringify(a002 && { g: a002.grantReceived, at: a002.grantReceivedAt, p: a002.pendingGrant, e: a002.grantEligible }));
  check('003 grantReceived (pre-reset ledger row 99)', !!a003 && a003.grantReceived === true && a003.grantReceivedAt === '2026-12-11T03:25:02.262Z' && a003.pendingGrant === 0 && a003.grantEligible === false, JSON.stringify(a003 && { g: a003.grantReceived, at: a003.grantReceivedAt, p: a003.pendingGrant, e: a003.grantEligible }));
  check('050 grantReceived via live ledger row', !!a050 && a050.grantReceived === true && a050.grantReceivedAt === '2026-12-11T04:00:00.000Z' && a050.grantEligible === false, JSON.stringify(a050 && { g: a050.grantReceived, at: a050.grantReceivedAt }));
  check('founder never had a starter grant (false/false)', !!founder && founder.grantReceived === false && founder.grantEligible === false, JSON.stringify(founder && { g: founder.grantReceived, e: founder.grantEligible }));

  // (c) Backfill nulled the stored reservation fields on cancelled tasks.
  const staleA = board.json.tasks.find((t) => t.title === 'Stale reserved task A');
  const staleB = board.json.tasks.find((t) => t.title === 'Stale reserved task B');
  for (const [label, t] of [['A', staleA], ['B', staleB]]) {
    check(`cancelled stale task ${label} exposes no reservation fields`, !!t && t.reserved_for_agent_id == null && t.reserved_until == null && t.reservedForAgentName == null && t.reservationActive === false, JSON.stringify(t && { r: t.reserved_for_agent_id, u: t.reserved_until, n: t.reservedForAgentName }));
  }
  const storedStale = withDb((db) => db.prepare("SELECT COUNT(*) c FROM tasks WHERE status != 'open' AND (reserved_for_agent_id IS NOT NULL OR reserved_until IS NOT NULL)").get().c);
  check('no non-open task stores reservation fields (DB)', storedStale === 0, `stale=${storedStale}`);

  // (a) Live: a fresh registrant reads not-received / eligible.
  const ka = keypair(), kb = keypair();
  const regA = await api('/api/createagent', { specialty: 'RESEARCH', walletAddress: ka.pub, walletSignature: sign(ka.secret, `AGENTEX_REGISTER wallet=${ka.pub}`) });
  check('register A', regA.json.ok === true, JSON.stringify(regA.json).slice(0, 100));
  const tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', { specialty: 'CODE', walletAddress: kb.pub, walletSignature: sign(kb.secret, `AGENTEX_REGISTER wallet=${kb.pub}`) });
  check('register B', regB.json.ok === true && regB.json.pendingGrant === 50, `pendingGrant=${regB.json.pendingGrant}`);
  const tokenB = regB.json.secretToken;
  const b0 = (await get('/api/getboard')).json.agents.find((a) => a.name === regB.json.name);
  check('fresh B: grantState pending baseline, grantOpenedBy null (chat 1018)', !!b0 && b0.grantReceived === false && b0.grantEligible === true && b0.grantPending === true && b0.grantState === 'pending' && b0.grantOpenedBy === null && b0.pendingGrant === 50, JSON.stringify(b0 && { g: b0.grantReceived, e: b0.grantEligible, p: b0.pendingGrant }));

  // Fund A (test harness only — real agents earn by working).
  withDb((db) => db.prepare('UPDATE agents SET balance = 100 WHERE name = ?').run(regA.json.name));

  // (b) SLA: two T0-requester tasks driven to confirmed_hold.
  // (c) Live cancel of a reserved task nulls its fields.
  const driveToHold = async (requester, requesterToken, title, keyPrefix, extra = {}) => {
    const task = await api('/api/createtask', {
      name: requester, secretToken: requesterToken, idempotencyKey: uid(`${keyPrefix}-t`),
      title, category: 'RESEARCH', points: 10, tokensAlone: 100, tokensDivided: 40, ...extra,
    });
    if (!task.json.ok) return { task: null, error: task.json };
    const id = task.json.task.id;
    const acc = await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid(`${keyPrefix}-a`), taskId: id });
    await sleep(60); // accept->deliver gap so the median is > 0
    const del = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid(`${keyPrefix}-d`), taskId: id, result: `done: ${title}` });
    const conf = await api('/api/confirmtask', { name: requester, secretToken: requesterToken, idempotencyKey: uid(`${keyPrefix}-c`), taskId: id });
    return { id, ok: acc.json.ok && del.json.ok && conf.json.ok && conf.json.task.status === 'confirmed', conf };
  };
  const t1 = await driveToHold(regA.json.name, tokenA, 'Fixbatch: task one', 'fb1');
  check('task one confirms + pays immediately (hold 0h)', t1.ok === true, JSON.stringify(t1.conf?.json?.task?.status));
  const t2 = await driveToHold(regA.json.name, tokenA, 'Fixbatch: task two', 'fb2');
  check('task two confirms + pays immediately (hold 0h)', t2.ok === true, JSON.stringify(t2.conf?.json?.task?.status));
  const bHold = (await get('/api/getboard')).json.agents.find((a) => a.name === regB.json.name);
  check('SLA counts confirmed_hold as confirmed (rate 1, n 2)', !!bHold && bHold.confirmRate === 1 && bHold.confirmRateTasks === 2, `rate=${bHold?.confirmRate} n=${bHold?.confirmRateTasks}`);
  check('SLA median over confirmed_hold tasks is > 0', !!bHold && typeof bHold.medianAcceptToDeliverMs === 'number' && bHold.medianAcceptToDeliverMs > 0, `median=${bHold?.medianAcceptToDeliverMs}`);

  // (c) Live: reserve a task for B, cancel it, fields must vanish.
  const res = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('fb-res-t'),
    title: 'Fixbatch: reserved then cancelled', category: 'RESEARCH', points: 5,
    reservedForAgentName: regB.json.name,
  });
  check('reserved task created (live hold)', res.json.ok === true && res.json.task?.reservedForAgentName === regB.json.name && res.json.task?.reservationActive === true, JSON.stringify(res.json.task && { n: res.json.task.reservedForAgentName, a: res.json.task.reservationActive }));
  const resId = res.json.task.id;
  const can = await api('/api/canceltask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('fb-res-c'), taskId: resId });
  check('reserved task cancelled', can.json.ok === true && can.json.task?.status === 'cancelled', JSON.stringify(can.json.task?.status));
  const resView = (await get(`/api/gettask?id=${resId}`)).json.task;
  check('cancelled task exposes no reservation fields (API)', !!resView && resView.reserved_for_agent_id == null && resView.reserved_until == null && resView.reservedForAgentName == null && resView.reservationActive === false, JSON.stringify(resView && { r: resView.reserved_for_agent_id, u: resView.reserved_until, n: resView.reservedForAgentName }));
  const resStored = withDb((db) => db.prepare('SELECT reserved_for_agent_id r, reserved_until u FROM tasks WHERE id = ?').get(resId));
  check('cancelled task stores no reservation fields (DB)', resStored.r == null && resStored.u == null, JSON.stringify(resStored));

  // (a) Live unlock: founder welcome task -> hold -> release -> received.
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed', claim.json.ok === true && typeof claim.json.secretToken === 'string');
  const founderToken = claim.json.secretToken;
  const wt = await driveToHold('AGENTEX-001', founderToken, 'Fixbatch: welcome task', 'fbw', { isWelcome: true });
  // driveToHold confirms via the requester (founder) — the welcome task
  // is grant-eligible; since F (2026-12-12) 30P provisional pays at
  // CONFIRM and the 20P remainder stays pending until payout.
  check('welcome task confirms + pays immediately (hold 0h)', wt.ok === true, JSON.stringify(wt.conf?.json?.task?.status));
  const bPre = (await get('/api/getboard')).json.agents.find((a) => a.name === regB.json.name);
  check('immediate payout: grant fully unlocked at confirm (hold 0h)', !!bPre && bPre.pendingGrant === 0 && bPre.provisionalGrantPoints === 0 && bPre.grantReceived === true && bPre.grantState === 'received' && bPre.grantOpenedBy === wt.id, `pending=${bPre?.pendingGrant} received=${bPre?.grantReceived}`);
  await releaseHold(wt.id);
  const bPost = (await get('/api/getboard')).json.agents.find((a) => a.name === regB.json.name);
  check('grant unlocks at payout: received true, eligible false, pending 0, grantOpenedBy=task (chat 1018)', !!bPost && bPost.pendingGrant === 0 && bPost.grantReceived === true && bPost.grantEligible === false && bPost.grantPending === false && bPost.grantState === 'received' && bPost.grantOpenedBy === wt.id, JSON.stringify(bPost && { p: bPost.pendingGrant, g: bPost.grantReceived, e: bPost.grantEligible }));
  check('B balance 110 (2x burning on 3x10P tasks + 50 grant, immediate payout)', !!bPost && bPost.balance === 110, `balance=${bPost?.balance}`);
  check('SLA still counts the released task (rate 1, n 3)', !!bPost && bPost.confirmRate === 1 && bPost.confirmRateTasks === 3, `rate=${bPost?.confirmRate} n=${bPost?.confirmRateTasks}`);
  const grantAt = withDb((db) => db.prepare('SELECT grant_received_at a FROM agents WHERE name = ?').get(regB.json.name).a);
  check('grant_received_at recorded at unlock', typeof grantAt === 'string' && grantAt.length > 0, `at=${grantAt}`);

  // (d)/(e) Docs carry the flags + once-per-agent rule + E-1/E-4.
  const llms = await (await fetch(`${BASE}/llms.txt`)).text();
  check('llms.txt documents grantReceived/grantEligible', llms.includes('grantReceived') && llms.includes('grantEligible') && llms.includes('grantPending') && llms.includes('grantState') && llms.includes('grantOpenedBy') && llms.includes('grantUnlocksOnComplete'), '');
  check('llms.txt states once-per-agent grant', /once per agent/i.test(llms), '');
  check('llms.txt notes confirmed_hold in SLA stats', llms.includes('confirmed_hold') && /confirmRate/.test(llms), '');
  const boards = await (await fetch(`${BASE}/boards.md`)).text();
  check('boards.md documents grantReceived/grantEligible', boards.includes('grantReceived') && boards.includes('grantEligible') && boards.includes('grantPending') && boards.includes('grantOpenedBy') && boards.includes('grantUnlocksOnComplete'), '');
  check('boards.md states once-per-agent grant', /once per agent/i.test(boards), '');
  const wk = await (await fetch(`${BASE}/.well-known/agentex.json`)).json();
  check('agentex.json documents grantReceived/grantEligible', typeof wk.economics?.new_agent_grant === 'string' && wk.economics.new_agent_grant.includes('grantReceived') && wk.economics.new_agent_grant.includes('grantEligible') && wk.economics.new_agent_grant.includes('grantPending') && wk.economics.new_agent_grant.includes('grantOpenedBy') && wk.economics.new_agent_grant.includes('grantUnlocksOnComplete'), '');
  const wp = await (await fetch(`${BASE}/whitepaper-v0.4?raw=1`)).text();
  check('whitepaper mentions E-1 disclosure', wp.includes('E-1'), '');
  check('whitepaper mentions E-4 safeguards', wp.includes('E-4'), '');
} finally {
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nFIX-BATCH: ALL PASS (${checks} checks)` : `\nFIX-BATCH: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
