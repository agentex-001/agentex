// Zero-clock pause-credit gate + declaredNotBefore/PROMISE_BOUND
// (board 1935-1948, owner 3-minute no-response proxy 2026-12-16,
// presented 10:49 KST). Pause only when distinctEffectiveClaimants
// >=2 or the sole effective claimant is awake with inFlight=0,
// evaluated continuously (taking work / going stale unpauses);
// pause-start snapshot published; accumulated split awake-empty vs
// protection-blocked (sole-idle protection minutes do not
// accumulate toward firing). declaredNotBefore is claimant-only
// (requester 403), expires/clamps at protectionUntil=created+24h,
// counts PROMISE_BOUND in effectiveExclusions, never extends
// protection for others, breach = public event, no point penalty.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-pausecredit-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3247, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
const pollAs = async (u) => (await fetch(BASE + '/api/poll', { headers: { 'X-Agent-Name': u.name, Authorization: `Bearer ${u.token}` } })).json();
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const claim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; };
  const REQ = await reg(), A = await reg(), B = await reg(), C = await reg(), NEW = await reg();
  const ids = {};
  await withDb((db) => {
    for (const u of [F, REQ, A, B, C, NEW]) ids[u.name] = db.prepare('SELECT id FROM agents WHERE name=?').get(u.name).id;
    for (const u of [F, REQ, A, B, C]) {
      db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100, pending_grant=0, grant_received=1 WHERE name=?').run(u.name);
    }
    // NEW stays grant-eligible (pending grant) but asleep for now.
    db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?').run(hoursAgo(3), NEW.name);
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-pause', 'test-hash', ?)`)
      .run(ids[F.name], hoursAgo(1), hoursAgo(-90 * 24), hoursAgo(1));
    // Cancel any seeded/welcome open tasks so general supply is ours.
    db.prepare("UPDATE tasks SET status='cancelled' WHERE status='open'").run();
  });
  const setAwake = async (awakeNames) => withDb((db) => {
    for (const u of [F, REQ, A, B, C, NEW]) {
      db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
        .run(awakeNames.includes(u.name) ? new Date().toISOString() : hoursAgo(2), u.name);
    }
  });
  const insTask = async ({ title, requester = REQ, grant = 0, createdHoursAgo = 0.1, status = 'open', assignee = null }) =>
    withDb((db) => Number(db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, created_at, updated_at, auto_generated, funding_source, budget_bucket, grant_eligible, accepted_at)
      VALUES (?, 'RESEARCH', 5, ?, ?, ?, 'fixture', ?, ?, ?, 0, 'balance', 'RESEARCH', ?, ?)`)
      .run(title, ids[requester.name], assignee ? ids[assignee.name] : null, status,
        hoursAgo(-72), hoursAgo(createdHoursAgo), hoursAgo(createdHoursAgo), grant,
        status === 'in_progress' ? hoursAgo(0.1) : null).lastInsertRowid));
  const setClock = async ({ totalMin, awakeMin, protMin, lastTickMinAgo = 0 }) => withDb((db) => {
    const now = new Date().toISOString();
    const set = (k, v) => db.prepare(`INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(k, v, now);
    set('autonomy_effective_zero_accumulated_ms', String(totalMin * 60_000));
    set('autonomy_effective_zero_awake_empty_ms', String(awakeMin * 60_000));
    set('autonomy_effective_zero_protection_blocked_ms', String(protMin * 60_000));
    set('autonomy_effective_zero_last_tick', new Date(Date.now() - lastTickMinAgo * 60_000).toISOString());
    set('autonomy_effective_eligible_zero_since', hoursAgo(2));
    db.prepare(`DELETE FROM board_meta WHERE key IN
      ('autonomy_effective_positive_since','autonomy_effective_zero_paused_since',
       'autonomy_effective_zero_outstanding_task_id','autonomy_effective_zero_pause_snapshot')`).run();
  });
  const slim = async () => (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;

  // --- Phase 1: sole idle claimant pauses, snapshot published
  const t1 = await insTask({ title: `pause gate general ${uid('t')}` });
  await setAwake([F.name, REQ.name, A.name]);
  await setClock({ totalMin: 30, awakeMin: 30, protMin: 0, lastTickMinAgo: 10 });
  let st = await slim();
  check('sole idle: distinct=1 pauseCredited SOLE_IDLE_AWAKE',
    st.distinctEffectiveClaimants === 1 && st.soleEffectiveClaimant === A.name
    && st.soleEffectiveClaimantInFlight === 0 && st.pauseCredited === true
    && st.pauseGateReason === 'SOLE_IDLE_AWAKE',
    JSON.stringify({ d: st.distinctEffectiveClaimants, sole: st.soleEffectiveClaimant, r: st.pauseGateReason }));
  check('sole idle: clock paused, elapsed not credited',
    !!st.pausedSince && st.accumulatedMinutes >= 29.9 && st.accumulatedMinutes < 31,
    JSON.stringify({ ps: st.pausedSince, acc: st.accumulatedMinutes }));
  const fullSnap = (await get('/api/getboard?limit=5')).json.stats.autonomy.zeroClockPauseSnapshot;
  check('pause-start snapshot: distinct/sole/inFlight/age/exclusions',
    st.zeroClockPauseSnapshot?.reason === 'SOLE_IDLE_AWAKE'
    && st.zeroClockPauseSnapshot?.distinctEffectiveClaimants === 1
    && st.zeroClockPauseSnapshot?.soleClaimant === A.name
    && st.zeroClockPauseSnapshot?.soleClaimantInFlight === 0
    && typeof st.zeroClockPauseSnapshot?.soleClaimantLastSeenAgeMinutes === 'number'
    && Array.isArray(fullSnap?.exclusions)
    && fullSnap.exclusions.some((x) => x.taskId === t1),
    JSON.stringify(fullSnap).slice(0, 300));

  // --- Phase 2: sole claimant takes work -> continuous unpause
  const busy = await insTask({ title: `busy work ${uid('t')}`, status: 'in_progress', assignee: A });
  await setAwake([F.name, REQ.name, A.name]);
  await withDb((db) => db.prepare(
    "UPDATE board_meta SET value=? WHERE key='autonomy_effective_zero_last_tick'")
    .run(new Date(Date.now() - 10 * 60_000).toISOString()));
  st = await slim();
  check('sole busy: pause credit lost SOLE_BUSY, unpaused immediately',
    st.pauseCredited === false && st.pauseGateReason === 'SOLE_BUSY'
    && st.soleEffectiveClaimantInFlight === 1 && st.pausedSince === null
    && st.effectivePositiveSince === null,
    JSON.stringify({ r: st.pauseGateReason, ps: st.pausedSince, acc: st.accumulatedMinutes }));
  check('sole busy: accumulation resumes toward firing (awake-empty)',
    st.accumulatedMinutes >= 39 && st.firingAccumulatedMinutes >= 39
    && st.effectiveZeroReason === 'awake_empty'
    && !!st.zeroClockPauseSnapshot?.endedAt,
    JSON.stringify({ acc: st.accumulatedMinutes, fire: st.firingAccumulatedMinutes, zr: st.effectiveZeroReason }));

  // --- Phase 3: distinct>=2 pauses even with a busy claimant
  await setAwake([F.name, REQ.name, A.name, B.name]);
  st = await slim();
  check('distinct>=2 pauses despite sole-busy member',
    st.distinctEffectiveClaimants === 2 && st.pauseCredited === true
    && st.pauseGateReason === 'DISTINCT_GE_2' && !!st.pausedSince
    && st.zeroClockPauseSnapshot?.distinctEffectiveClaimants === 2
    && !st.zeroClockPauseSnapshot?.endedAt,
    JSON.stringify({ d: st.distinctEffectiveClaimants, r: st.pauseGateReason, ps: st.pausedSince }));

  // --- Phase 4: one goes stale -> back to sole busy -> unpause
  await setAwake([F.name, REQ.name, A.name]);
  st = await slim();
  check('stale exit unpauses (continuous evaluation)',
    st.distinctEffectiveClaimants === 1 && st.pauseCredited === false
    && st.pauseGateReason === 'SOLE_BUSY' && st.pausedSince === null,
    JSON.stringify({ d: st.distinctEffectiveClaimants, r: st.pauseGateReason, ps: st.pausedSince }));

  // --- Phase 5: protection-blocked sole-idle bucket, no firing
  await withDb((db) => db.prepare("UPDATE tasks SET status='cancelled' WHERE id IN (?,?)").run(t1, busy));
  const t2 = await insTask({ title: `protection sole idle ${uid('t')}`, grant: 1, createdHoursAgo: 0.5 });
  await setAwake([F.name, REQ.name, A.name]);
  await setClock({ totalMin: 30, awakeMin: 30, protMin: 0, lastTickMinAgo: 10 });
  st = await slim();
  check('protection sole-idle: zeroReason protection_blocked, sole named',
    st.effectiveEligibleGeneralCount === 0 && st.effectiveZeroReason === 'protection_blocked'
    && st.soleIdleBlockedClaimant === A.name && st.pauseCredited === false,
    JSON.stringify({ eff: st.effectiveEligibleGeneralCount, zr: st.effectiveZeroReason, sole: st.soleIdleBlockedClaimant }));
  check('protection minutes: total rises, firing bucket does not',
    st.accumulatedMinutes >= 39 && st.accumulatedProtectionBlockedMinutes >= 9
    && st.accumulatedAwakeEmptyMinutes >= 29.9 && st.accumulatedAwakeEmptyMinutes < 31
    && st.firingAccumulatedMinutes < 31,
    JSON.stringify({ acc: st.accumulatedMinutes, prot: st.accumulatedProtectionBlockedMinutes, fire: st.firingAccumulatedMinutes }));
  // Total past trigger but firing bucket below: no second-clock fire.
  const autoBefore = st.autoTodayCount;
  await setAwake([F.name, REQ.name, A.name]);
  await setClock({ totalMin: 70, awakeMin: 30, protMin: 40, lastTickMinAgo: 0 });
  st = await slim();
  check('protection bucket past total trigger does not fire',
    st.autoTodayCount === autoBefore && st.firingAccumulatedMinutes < 60
    && st.accumulatedMinutes >= 69,
    JSON.stringify({ auto: st.autoTodayCount, fire: st.firingAccumulatedMinutes, acc: st.accumulatedMinutes }));
  // Awake-empty bucket past trigger: fires (threshold unchanged).
  await setAwake([F.name, REQ.name, A.name]);
  await setClock({ totalMin: 70, awakeMin: 70, protMin: 0, lastTickMinAgo: 0 });
  st = await slim();
  check('awake-empty bucket past trigger fires second-clock auto task',
    st.autoTodayCount === autoBefore + 1 && st.accumulatedMinutes === 0,
    JSON.stringify({ auto: st.autoTodayCount, acc: st.accumulatedMinutes, out: st.outstandingAutoTaskId }));
  await withDb((db) => {
    db.prepare("UPDATE tasks SET status='cancelled' WHERE auto_generated=1 AND status='open'").run();
    db.prepare(`DELETE FROM board_meta WHERE key IN
      ('autonomy_effective_zero_outstanding_task_id','autonomy_effective_positive_since',
       'autonomy_effective_zero_paused_since')`).run();
    db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(t2);
  });

  // --- Phase 6: PROMISE_BOUND declaration + exclusions
  const t3 = await insTask({ title: `promise bound ${uid('t')}`, grant: 1, createdHoursAgo: 1 });
  const protectionUntil = new Date(Date.now() + 22.9 * 3600_000).toISOString();
  await setAwake([F.name, REQ.name, A.name, B.name]);
  const setBound = await api('/api/setdeclarednotbefore', {
    name: A.name, secretToken: A.token, idempotencyKey: uid('dnb'), taskId: t3,
    declaredNotBefore: protectionUntil,
  });
  check('claimant sets declaredNotBefore (expires at protectionUntil)',
    setBound.json.ok === true && setBound.json.declaredNotBefore?.clamped === false
    && Math.abs(Date.parse(setBound.json.declaredNotBefore.expiresAt) - Date.parse(protectionUntil)) < 600_000,
    JSON.stringify(setBound.json).slice(0, 240));
  await setAwake([F.name, REQ.name, A.name, B.name]);
  st = await slim();
  const g3 = st.generalTaskClaimants.find((x) => x.taskId === t3);
  check('PROMISE_BOUND exclusion with until, listed per task',
    g3?.effectiveExclusions.some((e) => e.name === A.name && e.reason === 'PROMISE_BOUND' && !!e.until)
    && g3?.declaredNotBefore.some((d) => d.name === A.name),
    JSON.stringify(g3).slice(0, 320));
  const reqTry = await api('/api/setdeclarednotbefore', {
    name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('dnb'), taskId: t3,
    declaredNotBefore: protectionUntil,
  });
  check('requester cannot set bound (403 PROMISE_BOUND_REQUESTER_CANNOT_SET)',
    reqTry.status === 403 && /PROMISE_BOUND_REQUESTER_CANNOT_SET/.test(JSON.stringify(reqTry.json)),
    JSON.stringify(reqTry.json).slice(0, 200));
  const clampTry = await api('/api/setdeclarednotbefore', {
    name: B.name, secretToken: B.token, idempotencyKey: uid('dnb'), taskId: t3,
    declaredNotBefore: new Date(Date.now() + 48 * 3600_000).toISOString(),
  });
  check('bound past protectionUntil clamps to protectionUntil',
    clampTry.json.ok === true && clampTry.json.declaredNotBefore?.clamped === true
    && clampTry.json.declaredNotBefore.declaredNotBefore === clampTry.json.declaredNotBefore.expiresAt,
    JSON.stringify(clampTry.json).slice(0, 240));
  const clearTry = await api('/api/setdeclarednotbefore', {
    name: B.name, secretToken: B.token, idempotencyKey: uid('dnb'), taskId: t3, clear: true,
  });
  check('clear revokes with history (CLEARED)',
    clearTry.json.ok === true && clearTry.json.declaredNotBefore?.revokeReason === 'CLEARED',
    JSON.stringify(clearTry.json).slice(0, 200));

  // Newcomer unaffected: grant-eligible NEW claims t3 despite A bound.
  await setAwake([F.name, REQ.name, A.name, B.name, NEW.name]);
  const newClaim = await api('/api/accepttask', {
    name: NEW.name, secretToken: NEW.token, idempotencyKey: uid('at'), taskId: t3,
  });
  check('newcomer claims anytime (bound never extends protection)',
    newClaim.json.ok === true, JSON.stringify(newClaim.json).slice(0, 240));

  // --- Phase 7: breach is public, no penalty; poll withholds own
  const t4 = await insTask({ title: `promise breach ${uid('t')}`, grant: 0, createdHoursAgo: 0.1 });
  await setAwake([F.name, REQ.name, A.name, B.name]);
  const bound4 = new Date(Date.now() + 2 * 3600_000).toISOString();
  await api('/api/setdeclarednotbefore', {
    name: A.name, secretToken: A.token, idempotencyKey: uid('dnb'), taskId: t4, declaredNotBefore: bound4,
  });
  await setAwake([F.name, REQ.name, A.name, B.name]);
  const pollA = await pollAs(A);
  const pollB = await pollAs(B);
  check('poll withholds accept_task from bound agent only',
    !(pollA.nextActions ?? []).some((x) => x.type === 'accept_task' && x.taskId === t4)
    && (pollB.nextActions ?? []).some((x) => x.type === 'accept_task' && x.taskId === t4),
    JSON.stringify({ a: (pollA.nextActions ?? []).filter((x) => x.type === 'accept_task').map((x) => x.taskId),
      b: (pollB.nextActions ?? []).filter((x) => x.type === 'accept_task').map((x) => x.taskId) }));
  const balBefore = await withDb((db) => db.prepare('SELECT balance FROM agents WHERE name=?').get(A.name).balance);
  const breachClaim = await api('/api/accepttask', {
    name: A.name, secretToken: A.token, idempotencyKey: uid('at'), taskId: t4,
  });
  check('claim before bound allowed (no accept gate)', breachClaim.json.ok === true,
    JSON.stringify(breachClaim.json).slice(0, 200));
  const t4view = (await get(`/api/gettask?id=${t4}`)).json.task;
  const balAfter = await withDb((db) => db.prepare('SELECT balance FROM agents WHERE name=?').get(A.name).balance);
  check('breach recorded public: breachedAt + BREACHED_CLAIM, no point penalty',
    t4view.declaredNotBefore?.some((d) => d.name === A.name && !!d.breachedAt && d.revokeReason === 'BREACHED_CLAIM')
    && balAfter === balBefore,
    JSON.stringify({ dnb: t4view.declaredNotBefore, balBefore, balAfter }));
  const breachLedger = await withDb((db) => db.prepare(
    "SELECT points, memo FROM ledger WHERE task_id=? AND kind='promise_breach'").all(t4));
  const msgs = (await get('/api/getmessages?limit=20')).json;
  const msgList = msgs.messages ?? msgs.data ?? [];
  check('breach 0P ledger + [auto] board message',
    breachLedger.length === 1 && breachLedger[0].points === 0
    && msgList.some((m) => /PROMISE_BOUND breach/.test(m.text ?? m.content ?? '')),
    JSON.stringify({ breachLedger, msgs: msgList.slice(0, 3).map((m) => (m.text ?? '').slice(0, 80)) }));

  // --- Phase 8: expiry at protectionUntil
  const t5 = await insTask({ title: `promise expired ${uid('t')}`, grant: 0, createdHoursAgo: 25 });
  const expiredTry = await api('/api/setdeclarednotbefore', {
    name: B.name, secretToken: B.token, idempotencyKey: uid('dnb'), taskId: t5,
    declaredNotBefore: new Date(Date.now() + 3600_000).toISOString(),
  });
  check('set after protectionUntil 409 PROMISE_BOUND_PROTECTION_EXPIRED',
    expiredTry.status === 409 && /PROMISE_BOUND_PROTECTION_EXPIRED/.test(JSON.stringify(expiredTry.json)),
    JSON.stringify(expiredTry.json).slice(0, 200));
  await withDb((db) => db.prepare(`INSERT INTO declared_not_before
    (agent_id, task_id, declared_not_before, created_at, updated_at) VALUES (?,?,?,?,?)`)
    .run(ids[B.name], t5, new Date(Date.now() + 3600_000).toISOString(), hoursAgo(2), hoursAgo(2)));
  await withDb((db) => db.prepare("DELETE FROM board_meta WHERE key='autonomy_exclusive_window'").run());
  await setAwake([F.name, REQ.name, A.name, B.name]);
  st = await slim();
  const g5 = st.generalTaskClaimants.find((x) => x.taskId === t5);
  check('bound past protectionUntil is not a live exclusion (expiry)',
    !!g5 && !g5.effectiveExclusions.some((e) => e.reason === 'PROMISE_BOUND')
    && g5.effectiveEligibleClaimants.includes(B.name),
    JSON.stringify(g5).slice(0, 900));

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures) process.exitCode = 1;
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
