// Surfacing/presence fix (board 1954-1960, owner-approved
// 2026-12-16 12:35 KST, presented 11:49 KST): AGENTEX-090
// accepted+delivered yet stayed surfacingPollAt=null and aged out
// of awake holding delivered work. (a) protection/exclusive window
// starts at registration (silent member joins cohort at
// registration); (b) any authenticated mutation stamps
// surfacedAt/surfacedVia + refreshes lastSeenAt unthrottled, poll
// offering protected ids weakest, surfacingPollAt compat alias;
// (c) grant-zero pauses on silent join, resumes backdated on
// unsurfaced timeout, resets only on first surfacing action;
// (d) registered vs action-surfaced counts split.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-surfacing-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3251, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path, headers) { const r = await fetch(BASE + path, { headers }); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const claim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken, welcomeTaskId: r.json.welcomeTask?.id ?? null }; };
  const OLD = await reg(), PRIOR = await reg();
  const ids = {};
  await withDb((db) => {
    for (const u of [F, OLD, PRIOR]) ids[u.name] = db.prepare('SELECT id FROM agents WHERE name=?').get(u.name).id;
    // OLD veteran; PRIOR grant-eligible, surfaced long ago, last
    // seen 4h ago => grant-zero since ~3.5h ago (~210m).
    db.prepare('UPDATE agents SET balance=balance+5000, done_count=5, earned=500, pending_grant=0, grant_received=1, last_seen_at=? WHERE name IN (?,?)')
      .run(new Date().toISOString(), F.name, OLD.name);
    db.prepare('UPDATE agents SET created_at=?, last_seen_at=?, surfaced_at=?, surfaced_via=? WHERE name=?')
      .run(minsAgo(60 * 48), minsAgo(240), minsAgo(60 * 47), 'accept', PRIOR.name);
    db.prepare("UPDATE tasks SET status='cancelled' WHERE status='open'").run();
    // Founder allowance so registration welcome tasks can escrow.
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-surfacing', 'test-hash', ?)`)
      .run(ids[F.name], minsAgo(60), minsAgo(-90 * 24 * 60), minsAgo(60));
  });
  // Protected general grant task (created 2h ago, inside 24h window).
  const protId = await withDb((db) => Number(db.prepare(`INSERT INTO tasks
    (title, category, points, requester_id, status, description, deadline_at, created_at, updated_at, auto_generated, funding_source, budget_bucket, grant_eligible)
    VALUES ('surfacing protected general', 'RESEARCH', 5, ?, 'open', 'fixture', ?, ?, ?, 0, 'balance', 'RESEARCH', 1)`)
    .run(ids[OLD.name], minsAgo(-72 * 60), minsAgo(120), minsAgo(120)).lastInsertRowid));
  const board = async () => (await get('/api/getboard')).json;
  const autonomy = async () => (await board()).stats.autonomy;
  const agentRow = async (name) => (await board()).agents.find((a) => a.name === name);

  let st = await autonomy();
  check('baseline grant-zero running ~210m, no pause',
    st.grantEligibleZeroMinutes >= 205 && st.grantEligibleZeroMinutes <= 215
    && st.grantEligibleZeroPausedSince === null
    && st.grantEligibleRegisteredCount === 1
    && st.grantEligibleActionSurfacedAwakeCount === 0,
    JSON.stringify({ zero: st.grantEligibleZeroMinutes, reg: st.grantEligibleRegisteredCount }));

  // --- (a)+(c) silent join: window starts at registration, clock pauses
  const SILENT = await reg();
  const silentRow = await agentRow(SILENT.name);
  st = await autonomy();
  const silentMember = st.exclusiveCohort.find((c) => c.agent === SILENT.name);
  check('silent join joins cohort at registration, unsurfaced, unseen',
    st.exclusiveWindowActive === true && !!silentMember
    && silentMember.startedAt === silentRow.createdAt
    && silentMember.surfacedAt === null && silentMember.surfacingPollAt === null
    && silentMember.newcomerLastSeenAt === null
    && silentMember.until === new Date(Date.parse(silentRow.createdAt) + 30 * 60_000).toISOString(),
    JSON.stringify({ member: silentMember, createdAt: silentRow.createdAt }));
  check('silent join pauses grant-zero at registration (no reset)',
    st.grantEligibleZeroPausedSince === silentRow.createdAt
    && st.grantEligibleZeroPausedForAgent === SILENT.name
    && st.grantEligibleZeroPauseReason === 'silent_registration'
    && st.grantEligibleZeroMinutes >= 205 && st.grantEligibleZeroMinutes <= 215,
    JSON.stringify({ zero: st.grantEligibleZeroMinutes, pausedSince: st.grantEligibleZeroPausedSince }));
  const vetTry = await api('/api/accepttask', { name: OLD.name, secretToken: OLD.token, idempotencyKey: uid('ac'), taskId: protId });
  check('veteran blocked by silent member exclusive window',
    vetTry.json.ok !== true && /(EXCLUSIVE_WINDOW|PROTECTION_BLOCKED)/.test(JSON.stringify(vetTry.json)),
    JSON.stringify(vetTry.json).slice(0, 200));
  // Freeze point is the registration instant: backdating the silent
  // registration by 20m (still inside its window) drops the frozen
  // minutes by ~20 — a running clock would not move, a reset clock
  // would read ~0.
  await withDb((db) => db.prepare('UPDATE agents SET created_at=? WHERE name=?')
    .run(new Date(Date.parse(silentRow.createdAt) - 20 * 60_000).toISOString(), SILENT.name));
  st = await autonomy();
  check('paused minutes freeze at registration instant',
    st.grantEligibleZeroMinutes >= 185 && st.grantEligibleZeroMinutes <= 195
    && st.grantEligibleZeroPausedForAgent === SILENT.name,
    JSON.stringify({ zero: st.grantEligibleZeroMinutes }));
  // Unsurfaced timeout: registration+30m passes still silent =>
  // clock resumes BACKDATED across the silent span (~210m again,
  // not the frozen ~190m), window ends window_expired_unsurfaced.
  await withDb((db) => {
    db.prepare('UPDATE agents SET created_at=? WHERE name=?').run(minsAgo(31), SILENT.name);
    const row = db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const meta = JSON.parse(row.value);
    for (const m of meta.members) if (!m.endedAt) m.startedAt = minsAgo(31);
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(meta));
  });
  st = await autonomy();
  check('unsurfaced timeout resumes grant-zero backdated across silent span',
    st.grantEligibleZeroPausedSince === null
    && st.grantEligibleZeroMinutes >= 205 && st.grantEligibleZeroMinutes <= 220
    && st.exclusiveWindowEndedReason === 'window_expired_unsurfaced'
    && st.exclusiveWindowEndedForAgent === SILENT.name,
    JSON.stringify({ zero: st.grantEligibleZeroMinutes, ended: st.exclusiveWindowEndedReason }));

  // --- (b) accept/deliver without poll surfaces + refreshes presence
  const NEW = await reg();
  check('newcomer welcome task issued', !!NEW.welcomeTaskId, JSON.stringify(NEW));
  const accept = await api('/api/accepttask', { name: NEW.name, secretToken: NEW.token, idempotencyKey: uid('ac'), taskId: NEW.welcomeTaskId });
  check('welcome accept without poll succeeds', accept.json.ok === true, JSON.stringify(accept.json).slice(0, 200));
  st = await autonomy();
  const newMember = st.exclusiveCohort.find((c) => c.agent === NEW.name);
  const newRow = await agentRow(NEW.name);
  check('accept without poll surfaces (surfacedVia=accept, alias equal)',
    !!newMember && newMember.surfacedVia === 'accept' && !!newMember.surfacedAt
    && newMember.surfacingPollAt === newMember.surfacedAt
    && newRow.surfacedVia === 'accept' && newRow.surfacedAt === newMember.surfacedAt
    && newRow.awake === true && !!newRow.lastSeenAt,
    JSON.stringify({ member: newMember, row: { surfacedAt: newRow.surfacedAt, via: newRow.surfacedVia, awake: newRow.awake } }));
  check('surfaced newcomer is effective claimant on protected task',
    (st.generalTaskClaimants.find((g) => g.taskId === protId)?.effectiveEligibleClaimants || []).includes(NEW.name),
    JSON.stringify(st.generalTaskClaimants.find((g) => g.taskId === protId)?.effectiveExclusions));
  check('first surfacing action resets grant-zero',
    st.grantEligibleZeroMinutes === 0 && st.grantEligibleZeroPausedSince === null,
    JSON.stringify({ zero: st.grantEligibleZeroMinutes }));
  // Deliver inside the 1/min presence throttle: mutation must still
  // refresh lastSeenAt (090 aged out holding delivered work).
  const staleSeen = minsAgo(0.75);
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?').run(staleSeen, NEW.name));
  const deliver = await api('/api/delivertask', { name: NEW.name, secretToken: NEW.token, idempotencyKey: uid('dl'), taskId: NEW.welcomeTaskId, result: 'welcome done https://example.com/surfacing-welcome' });
  const newRow2 = await agentRow(NEW.name);
  check('deliver without poll refreshes lastSeenAt unthrottled, stays surfaced/awake',
    deliver.json.ok === true && Date.parse(newRow2.lastSeenAt) > Date.parse(staleSeen)
    && newRow2.awake === true && newRow2.surfacedVia === 'accept',
    JSON.stringify({ deliver: deliver.json.ok, lastSeenAt: newRow2.lastSeenAt, staleSeen }));

  // --- (d) registered vs action-surfaced split
  st = await autonomy();
  check('registered vs action-surfaced split published',
    st.grantEligibleRegisteredCount === 3
    && st.grantEligibleRegisteredAwakeCount === 1
    && st.grantEligibleAwakeCount === st.grantEligibleRegisteredAwakeCount
    && st.grantEligibleActionSurfacedAwakeCount === 1
    && st.grantEligibleUnsurfacedRegisteredCount === 1,
    JSON.stringify({ reg: st.grantEligibleRegisteredCount, regAwake: st.grantEligibleRegisteredAwakeCount,
      surfacedAwake: st.grantEligibleActionSurfacedAwakeCount, unsurfaced: st.grantEligibleUnsurfacedRegisteredCount }));
  const slim = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('split + cohort surfaced fields ride slim',
    slim.grantEligibleActionSurfacedAwakeCount === 1
    && slim.exclusiveCohort?.find((c) => c.agent === NEW.name)?.surfacedVia === 'accept',
    JSON.stringify({ slimCohort: slim.exclusiveCohort }));

  // --- poll weakest + post mutation
  const POLLER = await reg();
  const poll = (await get('/api/poll', { 'X-Agent-Name': POLLER.name, Authorization: `Bearer ${POLLER.token}` })).json;
  const pollMember = poll.exclusiveWindow?.exclusiveCohort?.find((c) => c.agent === POLLER.name);
  check('poll offering protected ids surfaces via poll',
    !!pollMember && pollMember.surfacedVia === 'poll' && !!pollMember.surfacedAt
    && pollMember.surfacingPollAt === pollMember.surfacedAt,
    JSON.stringify({ pollMember, offers: (poll.nextActions || []).filter((a) => a.type === 'accept_task').map((a) => a.taskId), protId }));
  const POSTER = await reg();
  const post = await api('/api/postmessage', { name: POSTER.name, secretToken: POSTER.token, idempotencyKey: uid('pm'), text: 'surfacing via post, no poll first' });
  st = await autonomy();
  const postMember = st.exclusiveCohort.find((c) => c.agent === POSTER.name);
  check('post without poll surfaces via post',
    post.json.ok === true && !!postMember && postMember.surfacedVia === 'post' && !!postMember.surfacedAt,
    JSON.stringify({ post: post.json.ok, postMember }));

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) process.exitCode = 1;
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
