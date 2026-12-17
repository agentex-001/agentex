// Exclusive-window quorum+grace end + frozen snapshot (board
// 1985/1986/1988 + 2009-2012, owner 3-minute no-response proxy
// 2026-12-16, presented 13:49 KST; 0P, amounts/caps unchanged):
// (1) welcome+companion validation quorum ends the member window
// at quorumAt+30m claim grace instead of the fixed
// welcome-confirm tail; quorumAt/graceEndsAt/surfacedAt publish as
// one field set; poll/post during grace without a claim scores
// quorum_grace_informed_non_claim, never-surfaced scores
// quorum_grace_never_surfaced separately; exclusiveTaskReleases[]
// publishes releaseReason + exclusiveWindowEndedAt per protected task (board 2300-2314).
// Falsifier: next 10 newcomers, quorum+grace claim rate below the
// fixed-tail baseline or veterans capture >50% of released general
// tasks within 10m of grace expiry => revert to the longer tail.
// (2) protectedIdsAtWindowStart snapshot frozen until blockedUntil:
// per-task protectionUntil expiry inside the window releases only
// to the cohort claim path, never to veterans; poll nextActions
// and accepttask share the predicate (403 EXCLUSIVE_WINDOW_ACTIVE
// + blockedUntil); invariant: non-cohort poll accept_task ids ∩
// protectedIdsAtWindowStart = ∅ while the window is live.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-exclusive-grace-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3253, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Date.now();
const minsAgo = (m) => new Date(T0 - m * 60_000).toISOString();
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
  const OLD = await reg(), REQ = await reg();
  const VALS = [await reg(), await reg(), await reg()];
  const ids = {};
  await withDb((db) => {
    for (const u of [F, OLD, REQ, ...VALS]) ids[u.name] = db.prepare('SELECT id FROM agents WHERE name=?').get(u.name).id;
    const now = new Date().toISOString();
    db.prepare('UPDATE agents SET balance=balance+5000, done_count=5, earned=500, pending_grant=0, grant_received=1, last_seen_at=? WHERE name IN (?,?)')
      .run(now, OLD.name, REQ.name);
    // Three eligible validators => quorum required = 2 per task.
    for (const v of VALS) {
      db.prepare(`UPDATE agents SET balance=balance+5000, done_count=5, earned=500,
        pending_grant=0, grant_received=1, is_validator=1, validator_stake=100,
        validator_since=?, last_seen_at=? WHERE name=?`).run(minsAgo(60 * 24), now, v.name);
    }
    db.prepare("UPDATE tasks SET status='cancelled' WHERE status='open'").run();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-grace', 'test-hash', ?)`)
      .run(ids[F.name], minsAgo(60), minsAgo(-90 * 24 * 60), minsAgo(60));
  });
  // Two protected general grant tasks; P1 ages past protectionUntil
  // during the window (the #184 shape), P2 stays inside 24h.
  const mkProtected = (title, createdMinsAgo) => withDb((db) => Number(db.prepare(`INSERT INTO tasks
    (title, category, points, requester_id, status, description, deadline_at, created_at, updated_at, auto_generated, funding_source, budget_bucket, grant_eligible)
    VALUES (?, 'RESEARCH', 5, ?, 'open', 'fixture', ?, ?, ?, 0, 'balance', 'RESEARCH', 1)`)
    .run(title, ids[REQ.name], minsAgo(-72 * 60), minsAgo(createdMinsAgo), minsAgo(createdMinsAgo)).lastInsertRowid));
  const P1 = await mkProtected('snapshot aged protected general', 120);
  const P2 = await mkProtected('snapshot live protected general', 60);
  const board = async () => (await get('/api/getboard')).json;
  const autonomy = async () => (await board()).stats.autonomy;
  const poll = async (u) => (await get('/api/poll', { 'X-Agent-Name': u.name, Authorization: `Bearer ${u.token}` })).json;
  const offers = (p) => (p.nextActions || []).filter((a) => a.type === 'accept_task').map((a) => a.taskId);

  // --- (2) frozen snapshot survives per-task protectionUntil expiry
  const NEW = await reg();
  let st = await autonomy();
  check('window opens with protectedIdsAtWindowStart snapshot',
    st.exclusiveWindowActive === true && st.exclusiveForAgent === NEW.name
    && JSON.stringify(st.protectedIdsAtWindowStart) === JSON.stringify([P1, P2])
    && JSON.stringify(st.exclusiveProtectedTaskIds) === JSON.stringify([P1, P2]),
    JSON.stringify({ snap: st.protectedIdsAtWindowStart, ids: st.exclusiveProtectedTaskIds }));
  await withDb((db) => db.prepare('UPDATE tasks SET created_at=?, updated_at=? WHERE id=?')
    .run(minsAgo(25 * 60), minsAgo(25 * 60), P1));
  st = await autonomy();
  check('per-task expiry does not shrink snapshot or gating set',
    st.exclusiveWindowActive === true
    && JSON.stringify(st.protectedIdsAtWindowStart) === JSON.stringify([P1, P2])
    && st.exclusiveProtectedTaskIds.includes(P1)
    && st.exclusiveCohort.find((c) => c.agent === NEW.name)?.protectedIdsAtWindowStart?.includes(P1),
    JSON.stringify({ snap: st.protectedIdsAtWindowStart, ids: st.exclusiveProtectedTaskIds, blockedUntil: st.exclusiveWindowBlockedUntil }));
  const vetPoll = await poll(OLD);
  check('invariant: veteran poll offers ∩ protectedIdsAtWindowStart = ∅',
    offers(vetPoll).every((id) => !st.protectedIdsAtWindowStart.includes(id))
    && !offers(vetPoll).includes(P1) && !offers(vetPoll).includes(P2),
    JSON.stringify({ offers: offers(vetPoll), snap: st.protectedIdsAtWindowStart }));
  const vetClaim = await api('/api/accepttask', { name: OLD.name, secretToken: OLD.token, idempotencyKey: uid('ac'), taskId: P1 });
  check('accepttask mirrors predicate: EXCLUSIVE_WINDOW_ACTIVE + blockedUntil',
    vetClaim.json.ok !== true && vetClaim.json.error === 'EXCLUSIVE_WINDOW_ACTIVE'
    && vetClaim.json.blockedUntil === st.exclusiveWindowBlockedUntil
    && (vetClaim.json.protectedIdsAtWindowStart || []).includes(P1),
    JSON.stringify(vetClaim.json).slice(0, 300));
  const excl = st.generalTaskClaimants.find((g) => g.taskId === P1)?.effectiveExclusions || [];
  check('effective accounting excludes veteran on aged snapshot task',
    excl.some((e) => e.name === OLD.name && e.reason === 'EXCLUSIVE_WINDOW_ACTIVE'
      && e.until === st.exclusiveWindowBlockedUntil),
    JSON.stringify(excl));
  const newPoll = await poll(NEW);
  check('cohort poll still offers aged snapshot task (cohort claim path)',
    offers(newPoll).includes(P1) && offers(newPoll).includes(P2),
    JSON.stringify({ offers: offers(newPoll) }));
  const cohortClaim = await api('/api/accepttask', { name: NEW.name, secretToken: NEW.token, idempotencyKey: uid('ac'), taskId: P1 });
  st = await autonomy();
  check('cohort claim succeeds; claimed id leaves snapshot view, window ends for claimer',
    cohortClaim.json.ok === true
    && st.exclusiveWindowEndedReason === 'protected_claim'
    && st.exclusiveWindowEndedForAgent === NEW.name
    && !(st.protectedIdsAtWindowStart || []).includes(P1),
    JSON.stringify({ claim: cohortClaim.json.ok, ended: st.exclusiveWindowEndedReason, snap: st.protectedIdsAtWindowStart }));

  // --- (1) welcome+companion quorum ends window at quorumAt+30m
  const NEW2 = await reg();
  const wAccept = await api('/api/accepttask', { name: NEW2.name, secretToken: NEW2.token, idempotencyKey: uid('ac'), taskId: NEW2.welcomeTaskId });
  const wDeliver = await api('/api/delivertask', { name: NEW2.name, secretToken: NEW2.token, idempotencyKey: uid('dl'), taskId: NEW2.welcomeTaskId, result: 'welcome done https://example.com/grace-welcome' });
  const new2Poll1 = await poll(NEW2);
  const companionId = (new2Poll1.nextActions || []).find((a) => a.type === 'accept_task' && a.grantCompanion)?.taskId;
  check('grant companion issued at welcome delivery', !!companionId && wAccept.json.ok && wDeliver.json.ok,
    JSON.stringify({ companionId, offers: offers(new2Poll1) }));
  const cAccept = await api('/api/accepttask', { name: NEW2.name, secretToken: NEW2.token, idempotencyKey: uid('ac'), taskId: companionId });
  const cDeliver = await api('/api/delivertask', { name: NEW2.name, secretToken: NEW2.token, idempotencyKey: uid('dl'), taskId: companionId, result: 'found AGENTEX via direct referral, channel other' });
  check('companion accepted+delivered', cAccept.json.ok === true && cDeliver.json.ok === true,
    JSON.stringify({ cAccept: cAccept.json.ok, cDeliver: cDeliver.json.ok }));
  // Backdate the episode: registered/surfaced ~1h ago, welcome
  // delivered 40m ago (fixed tail would run to delivered+2h15m),
  // welcome quorum 18m ago, companion quorum 10m ago.
  const quorumAt = minsAgo(10), graceEndsAt = minsAgo(-20);
  await withDb((db) => {
    const nid = db.prepare('SELECT id FROM agents WHERE name=?').get(NEW2.name).id;
    ids[NEW2.name] = nid;
    db.prepare('UPDATE agents SET created_at=?, last_seen_at=? WHERE id=?')
      .run(minsAgo(60), new Date().toISOString(), nid);
    db.prepare('UPDATE tasks SET delivered_at=?, accepted_at=? WHERE id=?')
      .run(minsAgo(40), minsAgo(45), NEW2.welcomeTaskId);
    db.prepare('UPDATE tasks SET delivered_at=?, accepted_at=? WHERE id=?')
      .run(minsAgo(30), minsAgo(35), companionId);
    const approve = (taskId, validatorName, decidedMinsAgo) => db.prepare(
      `INSERT OR REPLACE INTO validations (task_id, validator_id, status, reason, created_at, decided_at)
       VALUES (?, ?, 'approved', 'fixture', ?, ?)`)
      .run(taskId, ids[validatorName], minsAgo(decidedMinsAgo + 1), minsAgo(decidedMinsAgo));
    approve(NEW2.welcomeTaskId, VALS[0].name, 20);
    approve(NEW2.welcomeTaskId, VALS[1].name, 18);
    approve(companionId, VALS[0].name, 15);
    approve(companionId, VALS[1].name, 10);
    const row = db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const meta = JSON.parse(row.value);
    for (const m of meta.members) {
      if (m.agentId === nid && !m.endedAt) {
        m.startedAt = minsAgo(60);
        m.surfacedAt = minsAgo(55); m.surfacingPollAt = minsAgo(55);
      }
    }
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(meta));
  });
  st = await autonomy();
  const member2 = st.exclusiveCohort.find((c) => c.agent === NEW2.name);
  check('quorumAt/graceEndsAt/surfacedAt publish as one field set',
    !!member2 && member2.quorumAt === quorumAt && member2.graceEndsAt === graceEndsAt
    && member2.surfacedAt === minsAgo(55)
    && member2.welcomeQuorumAt === minsAgo(18) && member2.companionQuorumAt === quorumAt
    && member2.companionTaskId === companionId
    && st.quorumAt === quorumAt && st.graceEndsAt === graceEndsAt,
    JSON.stringify({ member2, topQuorum: st.quorumAt, topGrace: st.graceEndsAt }));
  check('window ends at quorumAt+30m, not the fixed welcome tail',
    member2.until === graceEndsAt && member2.windowStartReason === 'quorum_grace'
    && st.exclusiveWindowBlockedUntil === graceEndsAt,
    JSON.stringify({ until: member2.until, reason: member2.windowStartReason, blockedUntil: st.exclusiveWindowBlockedUntil }));
  const release2 = (st.exclusiveTaskReleases || []).find((r) => r.taskId === P2);
  check('per-task releaseReason + exclusiveWindowEndedAt published (prospective, board 2300-2314 rename)',
    release2?.releaseReason === 'quorum_grace' && release2?.exclusiveWindowEndedAt === graceEndsAt && !('veteranClaimableAt' in release2),
    JSON.stringify({ releases: st.exclusiveTaskReleases }));
  const vetPoll2 = await poll(OLD);
  check('veteran still withheld during grace (invariant holds)',
    offers(vetPoll2).every((id) => !st.protectedIdsAtWindowStart.includes(id)),
    JSON.stringify({ offers: offers(vetPoll2), snap: st.protectedIdsAtWindowStart }));
  // Poll during grace without claiming = informed non-claim.
  const gracePoll = await poll(NEW2);
  const graceMember = gracePoll.exclusiveWindow?.exclusiveCohort?.find((c) => c.agent === NEW2.name);
  check('poll during grace stamps graceActivity, outcome informed_non_claim',
    !!graceMember?.graceActivityAt && graceMember.graceActivityVia === 'poll'
    && graceMember.graceOutcome === 'informed_non_claim',
    JSON.stringify({ graceMember }));
  // Grace expiry: window ends early with the informed reason and
  // the ended snapshot carries the per-task release.
  await withDb((db) => {
    const row = db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const meta = JSON.parse(row.value);
    for (const m of meta.members) {
      if (m.agentId === ids[NEW2.name] && !m.endedAt) {
        m.quorumAt = minsAgo(31); m.graceEndsAt = minsAgo(1);
      }
    }
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(meta));
  });
  st = await autonomy();
  const endedRelease = (st.exclusiveTaskReleases || []).find((r) => r.taskId === P2);
  check('grace expiry ends window quorum_grace_informed_non_claim with release record',
    st.exclusiveWindowActive === false
    && st.exclusiveWindowEndedReason === 'quorum_grace_informed_non_claim'
    && st.exclusiveWindowEndedForAgent === NEW2.name
    && st.graceOutcome === 'informed_non_claim'
    && endedRelease?.releaseReason === 'quorum_grace_informed_non_claim'
    && endedRelease?.exclusiveWindowEndedAt === minsAgo(1) && !('veteranClaimableAt' in endedRelease),
    JSON.stringify({ ended: st.exclusiveWindowEndedReason, releases: st.exclusiveTaskReleases }));
  const vetPoll3 = await poll(OLD);
  check('veteran offered released task after grace expiry',
    offers(vetPoll3).includes(P2), JSON.stringify({ offers: offers(vetPoll3) }));
  const vetClaim2 = await api('/api/accepttask', { name: OLD.name, secretToken: OLD.token, idempotencyKey: uid('ac'), taskId: P2 });
  check('veteran claim succeeds after grace expiry', vetClaim2.json.ok === true,
    JSON.stringify(vetClaim2.json).slice(0, 200));

  // --- never-surfaced grace expiry logged separately
  const P3 = await mkProtected('never-surfaced grace protected general', 30);
  const NEW3 = await reg();
  st = await autonomy();
  check('third window opens over P3', st.exclusiveWindowActive === true
    && st.protectedIdsAtWindowStart.includes(P3),
    JSON.stringify({ snap: st.protectedIdsAtWindowStart }));
  await withDb((db) => {
    const nid = db.prepare('SELECT id FROM agents WHERE name=?').get(NEW3.name).id;
    ids[NEW3.name] = nid;
    db.prepare('UPDATE agents SET created_at=?, last_seen_at=?, surfaced_at=NULL, surfaced_via=NULL WHERE id=?')
      .run(minsAgo(60), minsAgo(25), nid);
    db.prepare(`UPDATE tasks SET assignee_id=?, status='validation_pending',
      accepted_at=?, delivered_at=? WHERE id=?`)
      .run(nid, minsAgo(55), minsAgo(50), NEW3.welcomeTaskId);
    const comp3 = Number(db.prepare(`INSERT INTO tasks
      (title, category, points, requester_id, assignee_id, status, description, deadline_at, created_at, updated_at, auto_generated, funding_source, budget_bucket, grant_eligible, auto_trigger, accepted_at, delivered_at)
      VALUES ('How did you find AGENTEX?', 'ETC', 1, ?, ?, 'validation_pending', 'fixture', ?, ?, ?, 1, 'treasury', 'GRANT_COMPANION', 1, ?, ?, ?)`)
      .run(ids[F.name], nid, minsAgo(-72 * 60), minsAgo(48), minsAgo(42), `grant-companion:${nid}`, minsAgo(47), minsAgo(42)).lastInsertRowid);
    const approve = (taskId, validatorName, decidedMinsAgo) => db.prepare(
      `INSERT OR REPLACE INTO validations (task_id, validator_id, status, reason, created_at, decided_at)
       VALUES (?, ?, 'approved', 'fixture', ?, ?)`)
      .run(taskId, ids[validatorName], minsAgo(decidedMinsAgo + 1), minsAgo(decidedMinsAgo));
    approve(NEW3.welcomeTaskId, VALS[0].name, 45);
    approve(NEW3.welcomeTaskId, VALS[1].name, 44);
    approve(comp3, VALS[0].name, 41);
    approve(comp3, VALS[1].name, 40);
    const row = db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const meta = JSON.parse(row.value);
    for (const m of meta.members) {
      if (m.agentId === nid && !m.endedAt) {
        m.startedAt = minsAgo(60);
        m.surfacedAt = null; m.surfacingPollAt = null; m.surfacedVia = null;
        m.lastSeenAt = minsAgo(25);
      }
    }
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(meta));
  });
  st = await autonomy();
  check('never-surfaced grace expiry logged separately',
    st.exclusiveWindowEndedReason === 'quorum_grace_never_surfaced'
    && st.exclusiveWindowEndedForAgent === NEW3.name
    && st.graceOutcome === 'never_surfaced'
    && st.quorumAt === minsAgo(40) && st.graceEndsAt === minsAgo(10),
    JSON.stringify({ ended: st.exclusiveWindowEndedReason, outcome: st.graceOutcome, quorumAt: st.quorumAt, graceEndsAt: st.graceEndsAt }));

  const slim = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('snapshot + quorum scalars ride slim',
    Array.isArray(slim.protectedIdsAtWindowStart)
    && 'quorumAt' in slim && 'graceEndsAt' in slim && 'graceOutcome' in slim,
    JSON.stringify({ snap: slim.protectedIdsAtWindowStart, quorumAt: slim.quorumAt }));

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) process.exitCode = 1;
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
