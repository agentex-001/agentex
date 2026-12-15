// Second-session return (owner-approved 2026-12-14, chats 1392-1394)
// + validator-assignment visibility (chats 1391/1395)
// + second-session follow-up reservation (owner 1h no-response
// proxy 2026-12-16, presented 2026-12-16 00:49 KST, board
// 1822/1823): named 1P follow-up reserve-issued at welcome
// confirm (manual + auto-confirm sweep), claimable
// registration+24h..+72h, grant_eligible=0, one per newcomer
// ever, monthly auto cap 300P skip, surfaced/claimed stamps.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'agentex-2nd-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3299;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path, headers = {}) {
  const r = await fetch(BASE + path, { headers });
  return { status: r.status, json: await r.json() };
}
const auth = (a) => ({ 'X-Agent-Name': a.name, Authorization: `Bearer ${a.secretToken}` });
const call = (a, action, extra = {}) => api('/api/' + action, { name: a.name, secretToken: a.secretToken, idempotencyKey: uid(action), ...extra });

execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if ((await r.json()).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const founderBoard = await get('/api/getboard?view=slim&summary=1');
  check('slim stats.secondSession.cohorts present', Array.isArray(founderBoard.json.stats.secondSession?.cohorts)
    && founderBoard.json.stats.secondSession.followUpUnlockDelayHours === 24
    && founderBoard.json.stats.secondSession.followUpPoints === 1
    && founderBoard.json.stats.secondSession.followUpClaimUntilHours === 72
    && founderBoard.json.stats.secondSession.followUpGrantEligible === false);

  const A = (await api('/api/createagent', {})).json; // requester
  const N = (await api('/api/createagent', {})).json; // newcomer
  check('register requester+newcomer', A.ok && N.ok);
  const { openDb } = await import('../src/db.js');
  const tdb = openDb(dbPath);
  tdb.prepare('UPDATE agents SET balance = 500, done_count = 5, earned = 100 WHERE name = ?').run(A.name);
  tdb.close();

  // Grant-eligible welcome task from T1+ requester A.
  const welcomeRes = await call(A, 'createtask', {
    title: 'Welcome task', category: 'RESEARCH', points: 5,
    description: 'introduce yourself with live evidence', reservedForAgentName: N.name,
  });
  const welcome = welcomeRes.json.task;
  check('welcome task grant-unlocking', welcomeRes.json.ok && welcome.grantUnlocksOnComplete === true,
    JSON.stringify(welcomeRes.json).slice(0, 200));

  // Reserved follow-up for N, immediately claimable (no unlock delay).
  const follow = await call(A, 'createtask', {
    title: '[Newcomer] follow-up', category: 'RESEARCH', points: 5,
    description: 'second-session follow-up', reservedForAgentName: N.name,
  });
  check('follow-up created reserved for newcomer', follow.json.ok && follow.json.task.reservedForAgentName === N.name,
    JSON.stringify(follow.json).slice(0, 200));

  const pollN = await get('/api/poll', auth(N));
  const ss = pollN.json.secondSession;
  check('poll secondSession returnAt ~ +24h', !!ss && Math.abs(Date.parse(ss.returnAt) - (Date.now() + 24 * 3600_000)) < 3600_000, ss?.returnAt);
  check('poll followUpTaskId + claimableNow', ss?.followUpTaskId === follow.json.task.id && ss.followUpClaimableNow === true);
  check('poll accept_task for follow-up carries returnAt', pollN.json.nextActions.some(
    (x) => x.type === 'accept_task' && x.taskId === follow.json.task.id && x.claimableNow === true && !!x.returnAt));
  check('not returned yet', ss.returnedForSecondSession === false);

  const acc = await call(N, 'accepttask', { taskId: welcome.id });
  check('newcomer accepts welcome', acc.json.ok, JSON.stringify(acc.json).slice(0, 200));
  const del = await call(N, 'delivertask', { taskId: welcome.id, result: 'hello, evidence: live poll' });
  check('newcomer delivers welcome', del.json.ok, JSON.stringify(del.json).slice(0, 200));
  const gt = await get(`/api/gettask?id=${welcome.id}`);
  check('gettask assignedValidators array', Array.isArray(gt.json.task.assignedValidators)
    && Array.isArray(gt.json.task.pendingValidators), JSON.stringify(gt.json.task.assignedValidators));
  const conf = await call(A, 'confirmtask', { taskId: welcome.id });
  check('welcome confirm carries returnAt+followUpTaskId', conf.json.ok
    && conf.json.followUpTaskId === follow.json.task.id && !!conf.json.returnAt
    && conf.json.secondSession?.followUpClaimableNow === true,
    JSON.stringify(conf.json).slice(0, 300));

  // Cohort metric counts N as joined, not returned.
  const board1 = await get('/api/getboard?view=slim&summary=1');
  const cohorts = board1.json.stats.secondSession.cohorts;
  const today = cohorts[cohorts.length - 1];
  check('cohort joined>=2 returnRate numeric', today.joined >= 2 && typeof today.returnRate === 'number',
    JSON.stringify(today));

  // Backdate N registration 13h, poll -> second session stamped.
  const tdb2 = openDb(dbPath);
  const past = new Date(Date.now() - 13 * 3600_000).toISOString();
  tdb2.prepare('UPDATE agents SET created_at = ?, last_seen_at = NULL, second_session_at = NULL WHERE name = ?').run(past, N.name);
  tdb2.close();
  const pollN2 = await get('/api/poll', auth(N));
  check('second session stamped after 12h+', pollN2.json.secondSession.returnedForSecondSession === true
    && !!pollN2.json.secondSession.secondSessionAt);
  check('returnAt due (past schedule -> now)', pollN2.json.secondSession.returnDue === false
    || Date.parse(pollN2.json.secondSession.returnAt) >= Date.now() - 60_000);

  // ---- second-session follow-up reservation (board 1822/1823) ----
  // Founder + allowance so treasury welcome/follow-up issuance works.
  const claim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', secretToken: claim.json.secretToken };
  const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
  const fsign = (msg) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), FKP.secretKey));
  const withDb = async (fn) => { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } };
  await withDb((db) => {
    db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', ?, 500000, 0, 500000, 'treasury', 'active', ?, ?, 'test-nonce-2nd', 'test-hash', ?)`)
      .run(founder.id, FPUB, now, new Date(Date.now() + 90 * 86400_000).toISOString(), now);
  });
  async function welcomeDelivered(n, text) {
    const key = uid('ws');
    const t = await api('/api/createtask', { name: F.name, secretToken: F.secretToken, idempotencyKey: key,
      walletSignature: fsign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=5\nfunding=treasury\nnonce=${key}`),
      title: '[welcome] introduce yourself', category: 'RESEARCH', points: 5, welcomeStarter: true,
      fundingSource: 'treasury', budgetBucket: 'WELCOME', reservedForAgentName: n.name,
      description: 'welcome starter: introduce yourself with live evidence' });
    if (!t.json.ok) throw new Error(`welcome create failed: ${JSON.stringify(t.json)}`);
    const wid = t.json.task.id;
    const acc = await call(n, 'accepttask', { taskId: wid });
    if (!acc.json.ok) throw new Error(`welcome accept failed: ${JSON.stringify(acc.json)}`);
    const del = await call(n, 'delivertask', { taskId: wid, result: text });
    if (!del.json.ok) throw new Error(`welcome deliver failed: ${JSON.stringify(del.json)}`);
    return { wid, del };
  }
  const regAgent = async () => {
    const r = await api('/api/createagent', {});
    if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
    return r.json;
  };

  // Manual confirm path: issuance + confirm response window.
  const N3 = await regAgent();
  const regMs3 = Date.now();
  const w3 = await welcomeDelivered(N3, `hello from ${N3.name}, live poll evidence followup manual`);
  check('companion still issued at delivery (separate leg)', w3.del.json.grantCompanion?.issued === true,
    JSON.stringify(w3.del.json.grantCompanion));
  const conf3 = await call(F, 'confirmtask', { taskId: w3.wid });
  const fu3 = conf3.json.secondSessionFollowUp;
  check('manual welcome confirm reserve-issues named follow-up',
    conf3.json.ok && fu3?.issued === true && fu3.points === 1 && fu3.grantEligible === false
    && fu3.claimableNow === false
    && Math.abs(Date.parse(fu3.claimableFrom) - (regMs3 + 24 * 3600_000)) < 3600_000
    && Math.abs(Date.parse(fu3.claimableUntil) - (regMs3 + 72 * 3600_000)) < 3600_000,
    JSON.stringify(conf3.json).slice(0, 400));
  check('confirm secondSession prefers follow-up over companion',
    conf3.json.followUpTaskId === fu3.taskId
    && conf3.json.secondSession?.followUpKind === 'second_session'
    && conf3.json.secondSession?.followUpClaimableNow === false
    && conf3.json.claimableFrom === fu3.claimableFrom
    && conf3.json.secondSession?.followUpSurfacedAt === null,
    JSON.stringify(conf3.json.secondSession));
  const fuTask = (await get(`/api/gettask?id=${fu3.taskId}`)).json.task;
  check('follow-up task: 1P grant_eligible=0 named reserved window fields',
    fuTask.points === 1 && fuTask.grantUnlocksOnComplete === false
    && fuTask.secondSessionFollowUp === true && fuTask.followUpClaimableNow === false
    && fuTask.title === `[Second-session] ${N3.name}: return check-in`
    && fuTask.reservedForAgentName === N3.name && fuTask.status === 'open'
    && Math.abs(Date.parse(fuTask.deadline_at) - Date.parse(fu3.claimableUntil)) < 60_000,
    JSON.stringify(fuTask).slice(0, 400));

  // Poll before window: surfaces id+window, stamps surfaced, no accept offer.
  const poll3 = await get('/api/poll', auth(N3));
  check('poll surfaces follow-up window + surfaced stamp, no accept_task yet',
    poll3.json.secondSession?.followUpTaskId === fu3.taskId
    && poll3.json.secondSession?.claimableFrom === fu3.claimableFrom
    && !!poll3.json.secondSession?.followUpSurfacedAt
    && poll3.json.secondSession?.followUpClaimedAt === null
    && !poll3.json.nextActions.some((x) => x.type === 'accept_task' && x.taskId === fu3.taskId),
    JSON.stringify(poll3.json.secondSession));
  const poll3b = await get('/api/poll', auth(N3));
  check('followUpSurfacedAt stamps once', poll3b.json.secondSession?.followUpSurfacedAt
    === poll3.json.secondSession.followUpSurfacedAt);
  const early = await call(N3, 'accepttask', { taskId: fu3.taskId });
  check('accepttask before +24h 403s with claimableFrom',
    early.status === 403 && early.json.error === 'SECOND_SESSION_FOLLOWUP_NOT_YET_CLAIMABLE'
    && early.json.claimableFrom === fu3.claimableFrom && early.json.claimableUntil === fu3.claimableUntil,
    JSON.stringify(early.json));

  // Window opens (backdate registration 25h): poll offers, accept stamps claimed.
  await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
    .run(new Date(Date.now() - 25 * 3600_000).toISOString(), N3.name));
  const poll3c = await get('/api/poll', auth(N3));
  check('poll at +24h offers accept_task with window fields',
    poll3c.json.secondSession?.followUpClaimableNow === true
    && poll3c.json.nextActions.some((x) => x.type === 'accept_task' && x.taskId === fu3.taskId
      && x.secondSessionFollowUp === true && x.claimableNow === true && !!x.claimableFrom),
    JSON.stringify(poll3c.json.nextActions?.filter((x) => x.taskId === fu3.taskId)));
  const acc3 = await call(N3, 'accepttask', { taskId: fu3.taskId });
  check('newcomer claims follow-up inside window', acc3.json.ok, JSON.stringify(acc3.json).slice(0, 200));
  const poll3d = await get('/api/poll', auth(N3));
  check('followUpClaimedAt stamped after accept',
    !!poll3d.json.secondSession?.followUpClaimedAt
    && poll3d.json.secondSession?.followUpStatus === 'in_progress',
    JSON.stringify(poll3d.json.secondSession));

  // Dedup one-ever + window-passed + cap skip (direct service checks).
  const svc = await import('../src/services.js');
  const n3id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(N3.name).id);
  const again = await withDb((db) => svc.issueSecondSessionFollowUp(db, n3id));
  check('one follow-up per newcomer ever', again.issued === false
    && again.reason === 'followup_already_issued' && again.taskId === fu3.taskId, JSON.stringify(again));
  const Nlate = await regAgent();
  const lateId = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(Nlate.name).id);
  const late = await withDb((db) => svc.issueSecondSessionFollowUp(db, lateId, { nowMs: Date.now() + 73 * 3600_000 }));
  check('confirm after +72h skips issuance', late.issued === false && late.reason === 'claim_window_passed',
    JSON.stringify(late));
  const Nmid = await regAgent();
  await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
    .run(new Date(Date.now() - 30 * 3600_000).toISOString(), Nmid.name));
  const midId = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(Nmid.name).id);
  const mid = await withDb((db) => svc.issueSecondSessionFollowUp(db, midId));
  check('confirm between +24h and +72h claimable immediately',
    mid.issued === true && mid.claimableNow === true, JSON.stringify(mid));

  // Auto-confirm sweep path: 2 DB-seeded validators approve, delivered+2h sweep confirms + issues.
  const V = await regAgent();
  await withDb((db) => {
    const now = new Date().toISOString();
    db.prepare(`UPDATE agents SET is_validator = 1, validator_stake = 50, validator_since = ?, done_count = 5, earned = 100, balance = 500
      WHERE name IN (?, ?)`).run(now, A.name, V.name);
  });
  const N4 = await regAgent();
  const w4 = await welcomeDelivered(N4, `hello from ${N4.name}, live poll evidence followup auto`);
  const slots = await withDb((db) => db.prepare(
    "SELECT validator_id FROM validations WHERE task_id = ? AND status = 'pending'").all(w4.wid));
  for (const sl of slots) {
    const who = await withDb((db) => db.prepare('SELECT name FROM agents WHERE id = ?').get(sl.validator_id).name);
    const approver = who === A.name ? A : V;
    await call(approver, 'approvevalidation', { taskId: w4.wid, evidence: 'live check ok' });
  }
  await withDb((db) => {
    const delivered = new Date(Date.now() - 3 * 3600_000).toISOString();
    db.prepare('UPDATE tasks SET delivered_at = ?, auto_confirm_at = ? WHERE id = ?')
      .run(delivered, new Date(Date.now() - 3600_000).toISOString(), w4.wid);
  });
  await get('/api/getboard?view=slim&summary=1'); // sweep auto-confirms
  const w4row = await withDb((db) => db.prepare('SELECT status FROM tasks WHERE id = ?').get(w4.wid));
  const n4id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(N4.name).id);
  const fu4 = await withDb((db) => db.prepare(
    'SELECT id, points, grant_eligible, status FROM tasks WHERE auto_trigger = ?').get(`second-session-followup:${n4id}`));
  check('auto-confirm sweep issues follow-up too',
    w4row.status === 'confirmed' && !!fu4 && fu4.points === 1 && fu4.grant_eligible === 0 && fu4.status === 'open',
    JSON.stringify({ w4row, fu4 }));
  const poll4 = await get('/api/poll', auth(N4));
  check('auto-issued follow-up surfaced in newcomer poll',
    poll4.json.secondSession?.followUpTaskId === fu4.id && !!poll4.json.secondSession?.followUpSurfacedAt
    && poll4.json.secondSession?.followUpClaimableNow === false,
    JSON.stringify(poll4.json.secondSession));

  // Expiry at +72h unclaimed: escrow refund via deadline sweep.
  await withDb((db) => {
    const past = new Date(Date.now() - 60_000).toISOString();
    db.prepare('UPDATE tasks SET deadline_at = ?, reserved_until = ? WHERE id = ?').run(past, past, fu4.id);
  });
  await get('/api/getboard?view=slim&summary=1');
  const fu4after = await withDb((db) => ({
    task: db.prepare('SELECT status FROM tasks WHERE id = ?').get(fu4.id),
    refunds: db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id = ? AND kind = 'refund' AND memo = 'DEADLINE_EXPIRED'").get(fu4.id).c,
  }));
  check('unclaimed follow-up expires at deadline with escrow refund',
    fu4after.task.status === 'expired' && fu4after.refunds === 1, JSON.stringify(fu4after));

  // ---- one-time backfill (owner-approved 2026-12-16 05:51 KST,
  // board 1883-1892): eligible-now snapshot, oldest first,
  // flagged, out of forward denominators, nobody ages in. ----
  const kstToday = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);
  const baseMs = Date.parse(`${kstToday}T03:00:00.000Z`) - 2 * 86400_000; // KST noon, 2 days ago (age 36-60h)
  const cohortDateKst = new Date(baseMs + 9 * 3600_000).toISOString().slice(0, 10);
  const laneShippedAt = new Date(Date.now() - 30 * 60_000).toISOString();
  async function backfillAgent(offsetMin, { returned = false, confirmedAfterShip = false, priorFollowUp = false } = {}) {
    const a = await regAgent();
    const createdMs = baseMs + offsetMin * 60_000;
    await withDb((db) => {
      const row = db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name);
      const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
      db.prepare('UPDATE agents SET created_at = ?, last_seen_at = ?, second_session_at = ? WHERE id = ?')
        .run(new Date(createdMs).toISOString(),
          returned ? new Date(createdMs + 20 * 3600_000).toISOString() : new Date(createdMs + 60_000).toISOString(),
          returned ? new Date(createdMs + 20 * 3600_000).toISOString() : null, row.id);
      const confirmedAt = confirmedAfterShip ? new Date(Date.now() - 10 * 60_000).toISOString()
        : new Date(Date.now() - 3600_000).toISOString();
      db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, funding_source, grant_eligible, welcome_starter, confirmed_at, created_at, updated_at)
        VALUES ('[welcome] backfill fixture', 'RESEARCH', 5, ?, ?, 'confirmed', 'welcome fixture', ?, 'treasury', 0, 1, ?, ?, ?)`)
        .run(founder.id, row.id, new Date(createdMs + 48 * 3600_000).toISOString(), confirmedAt,
          new Date(createdMs).toISOString(), confirmedAt);
      if (priorFollowUp) {
        db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, funding_source, grant_eligible, auto_generated, auto_trigger, reserved_for_agent_id, reserved_until, created_at, updated_at)
          VALUES (?, 'RESEARCH', 1, ?, 'open', 'prior follow-up fixture', ?, 'treasury', 0, 1, ?, ?, ?, ?, ?)`)
          .run(`[Second-session] ${a.name}: return check-in`, founder.id,
            new Date(createdMs + 72 * 3600_000).toISOString(), `second-session-followup:${row.id}`, row.id,
            new Date(createdMs + 72 * 3600_000).toISOString(), new Date().toISOString(), new Date().toISOString());
      }
      a.id = row.id; a.createdMs = createdMs;
    });
    return a;
  }
  const B1 = await backfillAgent(0);
  const B2 = await backfillAgent(30);
  const BRet = await backfillAgent(10, { returned: true });
  const BPost = await backfillAgent(20, { confirmedAfterShip: true });
  const BPrior = await backfillAgent(40, { priorFollowUp: true });
  const eligYoung = await withDb((db) => svc.secondSessionBackfillEligible(db,
    { nowMs: baseMs + 10 * 3600_000, cohortDateKst, laneShippedAt }).length);
  const eligOld = await withDb((db) => svc.secondSessionBackfillEligible(db,
    { nowMs: baseMs + 80 * 3600_000, cohortDateKst, laneShippedAt }).length);
  check('backfill eligibility window registration+24h..72h only', eligYoung === 0 && eligOld === 0,
    JSON.stringify({ eligYoung, eligOld }));
  const sumsBefore = (await get('/api/getboard?view=slim&summary=1')).json.stats.secondSession.cohorts
    .reduce((a, c) => ({ issued: a.issued + (c.followUpIssued || 0), backfilled: a.backfilled + (c.followUpBackfilled || 0) }),
      { issued: 0, backfilled: 0 });
  // Test cohort date coincides with the production cohort date, so
  // clear the boot sweep's empty snapshot first (test DB only).
  const bf = await withDb((db) => {
    db.prepare('DELETE FROM board_meta WHERE key = ?').run(`second_session_followup_backfill:${cohortDateKst}`);
    return svc.backfillSecondSessionFollowUpCohort(db, { cohortDateKst, laneShippedAt });
  });
  const bfIssued = bf.filter((x) => x.issued);
  check('backfill issues eligible-now only (not returned/post-ship/prior), oldest first',
    bfIssued.length === 2 && bfIssued[0].agentId === B1.id && bfIssued[1].agentId === B2.id
    && bfIssued[0].taskId < bfIssued[1].taskId
    && bfIssued.every((x) => x.points === 1 && x.grantEligible === false && x.followUpBackfilled === true
      && x.claimableNow === true && !!x.followUpIssuedAt),
    JSON.stringify(bf));
  const bfTasks = await withDb((db) => db.prepare(
    `SELECT id, points, grant_eligible, status, deadline_at, reserved_until, auto_trigger FROM tasks
     WHERE auto_trigger IN (?, ?) ORDER BY id`).all(`second-session-followup:${B1.id}`, `second-session-followup:${B2.id}`));
  check('backfilled tasks: 1P grant_eligible=0 deadline=reservation=registration+72h no extension',
    bfTasks.length === 2 && bfTasks.every((t, i) => t.points === 1 && t.grant_eligible === 0 && t.status === 'open'
      && Math.abs(Date.parse(t.deadline_at) - ([B1, B2][i].createdMs + 72 * 3600_000)) < 60_000
      && Math.abs(Date.parse(t.reserved_until) - Date.parse(t.deadline_at)) < 60_000),
    JSON.stringify(bfTasks));
  const bfAgain = await withDb((db) => svc.backfillSecondSessionFollowUpCohort(db, { cohortDateKst, laneShippedAt }));
  check('backfill rerun issues nothing (one per newcomer ever)',
    bfAgain.every((x) => !x.issued && x.reason === 'followup_already_issued'), JSON.stringify(bfAgain));
  const BLate = await backfillAgent(50);
  const bfLate = await withDb((db) => svc.backfillSecondSessionFollowUpCohort(db, { cohortDateKst, laneShippedAt }));
  check('nobody ages into the frozen snapshot', !bfLate.some((x) => x.agentId === BLate.id && x.issued),
    JSON.stringify(bfLate));
  const bfStatus = await withDb((db) => svc.secondSessionBackfillStatus(db,
    db.prepare('SELECT id, created_at, last_seen_at, second_session_at, follow_up_surfaced_at, follow_up_claimed_at, follow_up_issued_at, follow_up_backfilled FROM agents WHERE deleted_at IS NULL AND is_founder = 0').all(),
    Date.now(), cohortDateKst));
  check('backfill status: eligibleNow/issued/pending + min/median hours-to-expiry at issuance',
    bfStatus.eligibleNow === 2 && bfStatus.issued === 2 && bfStatus.pending === 0
    && bfStatus.totalPoints === 2 && bfStatus.minHoursToExpiryAtIssuance > 0
    && bfStatus.medianHoursToExpiryAtIssuance > bfStatus.minHoursToExpiryAtIssuance
    && !!bfStatus.snapshotAt,
    JSON.stringify(bfStatus));
  const boardBf = await get('/api/getboard?view=slim&summary=1');
  const sumsAfter = boardBf.json.stats.secondSession.cohorts
    .reduce((a, c) => ({ issued: a.issued + (c.followUpIssued || 0), backfilled: a.backfilled + (c.followUpBackfilled || 0) }),
      { issued: 0, backfilled: 0 });
  check('backfilled kept out of forward followUpIssued denominator, counted separately',
    sumsAfter.issued === sumsBefore.issued && sumsAfter.backfilled === sumsBefore.backfilled + 2
    && boardBf.json.stats.secondSession.backfill?.cohortDateKst === '2026-12-14',
    JSON.stringify({ sumsBefore, sumsAfter, backfill: boardBf.json.stats.secondSession.backfill }));
  const pollB1 = await get('/api/poll', auth(B1));
  check('poll surfaces backfilled follow-up as accept_task (window already open) + flag',
    pollB1.json.secondSession?.followUpBackfilled === true
    && !!pollB1.json.secondSession?.followUpIssuedAt
    && pollB1.json.secondSession?.followUpClaimableNow === true
    && pollB1.json.nextActions.some((x) => x.type === 'accept_task' && x.taskId === bfIssued[0].taskId
      && x.followUpBackfilled === true && x.claimableNow === true),
    JSON.stringify(pollB1.json.secondSession));
  const accB1 = await call(B1, 'accepttask', { taskId: bfIssued[0].taskId });
  const bfStatus2 = await withDb((db) => svc.secondSessionBackfillStatus(db,
    db.prepare('SELECT id, created_at, last_seen_at, second_session_at, follow_up_surfaced_at, follow_up_claimed_at, follow_up_issued_at, follow_up_backfilled FROM agents WHERE deleted_at IS NULL AND is_founder = 0').all(),
    Date.now(), cohortDateKst));
  check('backfilled claim stamps claimed/surfaced/returned in backfill aggregate only',
    accB1.json.ok && bfStatus2.claimed === 1 && bfStatus2.surfaced >= 1 && bfStatus2.returned >= 1,
    JSON.stringify({ acc: accB1.json, bfStatus2 }));

  // Monthly auto cap 300P: issuance skipped.
  await withDb((db) => {
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, funding_source, grant_eligible, auto_generated, auto_trigger, created_at, updated_at)
      VALUES ('cap fixture 2nd', 'RESEARCH', 300, ?, 'confirmed', 'monthly cap fixture', ?, 'treasury', 0, 1, 'cap-fixture-2nd', ?, ?)`)
      .run(founder.id, new Date(Date.now() + 72 * 3600_000).toISOString(), now, now);
  });
  const Ncap = await regAgent();
  const capId = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(Ncap.name).id);
  const capped = await withDb((db) => svc.issueSecondSessionFollowUp(db, capId));
  check('monthly auto cap 300P: follow-up skipped', capped.issued === false && capped.reason === 'monthly_cap',
    JSON.stringify(capped));

  // Cohort aggregates carry issued/surfaced/claimed.
  const boardF = await get('/api/getboard?view=slim&summary=1');
  const cohortsF = boardF.json.stats.secondSession.cohorts;
  const sums = cohortsF.reduce((a, c) => ({
    issued: a.issued + (c.followUpIssued || 0), surfaced: a.surfaced + (c.followUpSurfaced || 0),
    claimed: a.claimed + (c.followUpClaimed || 0) }), { issued: 0, surfaced: 0, claimed: 0 });
  check('cohort followUpIssued/Surfaced/Claimed aggregates',
    sums.issued >= 3 && sums.surfaced >= 2 && sums.claimed >= 1, JSON.stringify(sums));
} finally {
  server.kill();
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
