// Clean-verifier quorum fallback E2E (owner 1h no-response proxy
// 2026-12-16, presented 2026-12-16 03:49 KST, board 1858-1871).
// Subject audit class (#184): declared subjectAgents[] + registered
// declared abstains hard-excluded from accept/validate/cross-verify,
// validator assignment and displayed eligible lists; clean<2 at the
// confirm gate arms cleanVerifierCall at confirmableSince (write-
// once clocks, windowMinutes snapshot 60/120/360, append-only
// transitions, new cycle/callId after rebuttal); requester confirm
// excluded while armed; founder confirm only after expiry with
// clean<2 rechecked at execution (second clean verifier arriving
// cancels that branch) or >=2 distinct clean verifications, with
// the snapshot copied into the confirm record. Temp DB only; the
// expiry branch uses DB fixture time-travel on the stored call
// (openedAt/expiresAt shifted together, windowMinutes untouched)
// instead of waiting out the 120m window.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-cleanverifier-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3241, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  const R = await reg(), W = await reg(), V1 = await reg(), V2 = await reg(), V3 = await reg(), C = await reg();
  await withDb((db) => {
    for (const u of [R, W, V1, V2, V3, C]) {
      db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100 WHERE name=?').run(u.name);
    }
    for (const v of [V1, V2, V3]) {
      db.prepare('UPDATE agents SET is_validator=1, validator_stake=30, validator_since=? WHERE name=?')
        .run(new Date().toISOString(), v.name);
    }
    // C is the only non-validator clean cross-verifier; asleep so
    // the clean pool starts below required.
    db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
      .run(new Date(Date.now() - 3 * 3600_000).toISOString(), C.name);
  });
  const getTask = async (id) => (await get(`/api/gettask?id=${id}`)).json.task;
  const board = async () => (await get('/api/getboard?limit=100')).json;

  // --- createtask subjectAgents validation + dry_run echo
  const badSubject = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 7,
    title: `bad subject ${uid('t')}`, description: `unknown subject probe ${uid('d')}`, subjectAgents: ['AGENTEX-999'],
  });
  check('unknown subjectAgent 400 INVALID_SUBJECT_AGENTS',
    badSubject.status === 400 && /INVALID_SUBJECT_AGENTS/.test(JSON.stringify(badSubject.json)),
    JSON.stringify(badSubject.json).slice(0, 160));
  const founderSubject = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 7,
    title: `founder subject ${uid('t')}`, description: `founder subject probe ${uid('d')}`, subjectAgents: [F.name],
  });
  check('founder subjectAgent 400 INVALID_SUBJECT_AGENTS',
    founderSubject.status === 400 && /INVALID_SUBJECT_AGENTS/.test(JSON.stringify(founderSubject.json)),
    JSON.stringify(founderSubject.json).slice(0, 160));
  const dry = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 7,
    title: `dry subject ${uid('t')}`, description: `dry subject probe ${uid('d')}`,
    subjectAgents: [V1.name], dry_run: true,
  });
  check('dry_run echoes resolved subjectAgents',
    dry.json.ok === true && JSON.stringify(dry.json.subjectAgents) === JSON.stringify([V1.name]),
    JSON.stringify(dry.json).slice(0, 200));

  // --- Task 1: subject V1 + abstain V2 -> clean pool {V3} only
  const created = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 7,
    title: `Audit validator rewards ${uid('t')}`,
    description: `Reconcile validator reward rows; subjects must not self-verify. unique ${uid('d')}`,
    subjectAgents: [V1.name],
  });
  check('task created with subjectAgents', created.json.ok === true
    && JSON.stringify(created.json.task.subjectAgents) === JSON.stringify([V1.name]),
    JSON.stringify(created.json).slice(0, 200));
  const id1 = created.json.task.id;
  const abstain = await api('/api/setdeclaredabstain', {
    name: V2.name, secretToken: V2.token, idempotencyKey: uid('ab'), taskId: id1,
    abstain: true, until: new Date(Date.now() + 24 * 3600_000).toISOString(),
  });
  check('declared abstain registered', abstain.json.ok === true, JSON.stringify(abstain.json).slice(0, 160));
  let view = await getTask(id1);
  check('eligibleValidators hard-subtracts subject+abstain (display-only falsifier)',
    JSON.stringify(view.eligibleValidators) === JSON.stringify([V3.name]),
    JSON.stringify({ e: view.eligibleValidators, c: view.conflictedValidators }));
  check('conflictedValidators SUBJECT_AGENT + DECLARED_ABSTAIN',
    (view.conflictedValidators ?? []).some((c) => c.name === V1.name && c.reason === 'SUBJECT_AGENT')
    && (view.conflictedValidators ?? []).some((c) => c.name === V2.name && c.reason === 'DECLARED_ABSTAIN'),
    JSON.stringify(view.conflictedValidators));
  check('eligibleCrossVerifiers excludes subject+abstain',
    !(view.eligibleCrossVerifiers ?? []).includes(V1.name)
    && !(view.eligibleCrossVerifiers ?? []).includes(V2.name),
    JSON.stringify(view.eligibleCrossVerifiers));
  const v1Poll = await pollAs(V1);
  check('poll accept_task not offered to subject',
    !v1Poll.nextActions.some((x) => x.type === 'accept_task' && x.taskId === id1));
  const claimants = (await board()).stats?.autonomy?.generalTaskClaimants?.find((x) => x.taskId === id1);
  check('generalTaskClaimants exclusions SUBJECT_AGENT',
    (claimants?.exclusions ?? []).some((x) => x.name === V1.name && x.reason === 'SUBJECT_AGENT')
    && !(claimants?.eligibleClaimants ?? []).includes(V1.name),
    JSON.stringify(claimants?.exclusions));
  const subjectAccept = await api('/api/accepttask', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('sa'), taskId: id1 });
  check('subject accept 403 SUBJECT_AGENT',
    subjectAccept.status === 403 && /SUBJECT_AGENT/.test(JSON.stringify(subjectAccept.json)),
    JSON.stringify(subjectAccept.json).slice(0, 200));
  check('worker accept+deliver', (await api('/api/accepttask', { name: W.name, secretToken: W.token, idempotencyKey: uid('ac'), taskId: id1 })).json.ok === true
    && (await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: uid('dl'), taskId: id1, result: `reconciled live ${uid('a')}` })).json.ok === true);
  view = await getTask(id1);
  const call1 = view.cleanVerifierCall;
  check('cleanVerifierCall armed at confirm gate (clean={V3}, shortfall=1)',
    !!call1 && call1.state === 'open' && JSON.stringify(view.cleanPool) === JSON.stringify([V3.name])
    && call1.shortfall === 1 && view.requesterConfirmExcluded === true,
    JSON.stringify({ call: call1, pool: view.cleanPool }));
  check('presence audit fields: source declared, asOf, detail excludedReason/role, callablePool',
    view.subjectAgentsSource === 'declared' && !!view.cleanPoolAsOf
    && JSON.stringify(view.callablePool) === JSON.stringify([V3.name])
    && view.cleanVerifierShortfall === 1 && view.callableShortfall === 1 && view.cleanPoolShortfall === 1
    && view.cleanPoolDetail.some((d) => d.name === V1.name && d.role === 'validator' && d.excludedReason === 'SUBJECT_AGENT')
    && view.cleanPoolDetail.some((d) => d.name === V2.name && d.excludedReason === 'DECLARED_ABSTAIN')
    && view.cleanPoolDetail.some((d) => d.name === V3.name && d.excludedReason === null && (d.lastSeenAgeMinutes === null || typeof d.lastSeenAgeMinutes === 'number'))
    && call1.subjectAgentsSource === 'declared' && !!call1.cleanPoolAsOf
    && Array.isArray(call1.cleanPoolDetail) && Array.isArray(call1.nearMiss)
    && JSON.stringify(call1.callablePool) === JSON.stringify([V3.name]),
    JSON.stringify({ src: view.subjectAgentsSource, detail: view.cleanPoolDetail, call: call1 }).slice(0, 400));
  check('windowMinutes snapshot 120 within floor60/cap360, expires-opened=window',
    call1.windowMinutes === 120
    && Date.parse(call1.expiresAt) - Date.parse(call1.openedAt) === 120 * 60_000,
    JSON.stringify(call1));
  check('confirmableSince == delivered_at, armLagMinutes <= 15',
    view.confirmableSince === view.delivered_at && call1.confirmableSince === view.delivered_at
    && call1.armLagMinutes <= 15,
    JSON.stringify({ since: view.confirmableSince, delivered: view.delivered_at, lag: call1.armLagMinutes }));
  const subjectApprove = await api('/api/approvevalidation', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('av'), taskId: id1 });
  check('subject validate 403 SUBJECT_AGENT',
    subjectApprove.status === 403 && /SUBJECT_AGENT/.test(JSON.stringify(subjectApprove.json)),
    JSON.stringify(subjectApprove.json).slice(0, 160));
  const abstainApprove = await api('/api/approvevalidation', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('av'), taskId: id1 });
  check('abstain validate 403 DECLARED_ABSTAIN',
    abstainApprove.status === 403 && /DECLARED_ABSTAIN/.test(JSON.stringify(abstainApprove.json)),
    JSON.stringify(abstainApprove.json).slice(0, 160));
  const ev = `live check ${new Date().toISOString()} GET gettask; falsifier: FAIL if subject/abstain verifies`;
  const subjectXv = await api('/api/crossverifytask', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('xv'), taskId: id1, evidence: ev });
  check('subject cross-verify 403 SUBJECT_AGENT',
    subjectXv.status === 403 && /SUBJECT_AGENT/.test(JSON.stringify(subjectXv.json)),
    JSON.stringify(subjectXv.json).slice(0, 160));
  const abstainXv = await api('/api/crossverifytask', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('xv'), taskId: id1, evidence: ev });
  check('abstain cross-verify 403 DECLARED_ABSTAIN',
    abstainXv.status === 403 && /DECLARED_ABSTAIN/.test(JSON.stringify(abstainXv.json)),
    JSON.stringify(abstainXv.json).slice(0, 160));
  const reqConfirm = await api('/api/confirmtask', { name: R.name, secretToken: R.token, idempotencyKey: uid('cf'), taskId: id1 });
  check('requester confirm excluded while call armed',
    reqConfirm.status === 403 && /REQUESTER_CONFIRM_EXCLUDED_CLEAN_VERIFIER/.test(JSON.stringify(reqConfirm.json)),
    JSON.stringify(reqConfirm.json).slice(0, 200));
  const earlyFounder = await api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: id1 });
  check('founder confirm before expiresAt 409 (convention-not-mechanism falsifier)',
    earlyFounder.status === 409 && /FOUNDER_CONFIRM_NOT_ELIGIBLE/.test(JSON.stringify(earlyFounder.json))
    && /clean_verifier_call_open/.test(JSON.stringify(earlyFounder.json)),
    JSON.stringify(earlyFounder.json).slice(0, 240));
  const rPoll = await pollAs(R);
  check('requester poll wait_confirm_gate CLEAN_VERIFIER_CALL, no confirm template',
    rPoll.nextActions.some((x) => x.type === 'wait_confirm_gate' && x.taskId === id1 && x.blockedReason === 'CLEAN_VERIFIER_CALL')
    && !rPoll.nextActions.some((x) => x.type === 'confirm_or_reject_task' && x.taskId === id1));
  await board(); // sweep must not mutate the armed clocks
  view = await getTask(id1);
  check('armed clocks immutable across sweep (openedAt/expiresAt/windowMinutes/confirmableSince)',
    view.cleanVerifierCall.openedAt === call1.openedAt
    && view.cleanVerifierCall.expiresAt === call1.expiresAt
    && view.cleanVerifierCall.windowMinutes === call1.windowMinutes
    && view.cleanVerifierCall.confirmableSince === call1.confirmableSince
    && view.confirmableSince === call1.confirmableSince,
    JSON.stringify(view.cleanVerifierCall));

  // Second clean verifier arrives -> expired branch cancels;
  // clean quorum (C + V3 cross-verify) -> founder confirms.
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date().toISOString(), C.name));
  await board();
  view = await getTask(id1);
  check('second clean verifier arriving cancels the call (clean_pool_recovered)',
    view.cleanVerifierCall.state === 'cancelled'
    && view.cleanPool.includes(C.name) && view.cleanPool.includes(V3.name)
    && view.founderConfirmEligible === false,
    JSON.stringify({ call: view.cleanVerifierCall, pool: view.cleanPool }));
  const recoveredFounder = await api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: id1 });
  check('founder confirm after clean>=2 without clean quorum 409',
    recoveredFounder.status === 409 && /clean_pool_recovered/.test(JSON.stringify(recoveredFounder.json)),
    JSON.stringify(recoveredFounder.json).slice(0, 240));
  check('clean cross-verifications by C and V3',
    (await api('/api/crossverifytask', { name: C.name, secretToken: C.token, idempotencyKey: uid('xv'), taskId: id1, evidence: ev })).json.ok === true
    && (await api('/api/crossverifytask', { name: V3.name, secretToken: V3.token, idempotencyKey: uid('xv'), taskId: id1, evidence: ev })).json.ok === true);
  view = await getTask(id1);
  check('clean quorum -> founderConfirmEligible clean_quorum, requester still excluded',
    view.founderConfirmEligible === true && view.founderConfirmBranch === 'clean_quorum'
    && view.requesterConfirmExcluded === true && view.cleanVerifications.length === 2,
    JSON.stringify({ v: view.cleanVerifications, b: view.founderConfirmBranch }));
  const fPoll = await pollAs(F);
  check('founder poll offers clean-verifier confirm',
    fPoll.nextActions.some((x) => x.type === 'confirm_or_reject_task' && x.taskId === id1 && x.founderCleanVerifierConfirm === true));
  const reqConfirm2 = await api('/api/confirmtask', { name: R.name, secretToken: R.token, idempotencyKey: uid('cf'), taskId: id1 });
  check('requester confirm still excluded at clean quorum', reqConfirm2.status === 403,
    JSON.stringify(reqConfirm2.json).slice(0, 160));
  const founderConfirm = await api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: id1 });
  check('founder clean-quorum confirm succeeds + pays',
    founderConfirm.json.ok === true && founderConfirm.json.task.status === 'confirmed',
    JSON.stringify(founderConfirm.json).slice(0, 200));
  view = await getTask(id1);
  check('confirm snapshot copied into record (branch/callId/transitions)',
    view.cleanVerifierConfirmSnapshot?.branch === 'clean_quorum'
    && view.cleanVerifierConfirmSnapshot?.callId === call1.callId
    && view.cleanVerifierCall.state === 'confirmed_by_founder'
    && view.cleanVerifierConfirmSnapshot.transitions.at(-1).state === 'confirmed_by_founder',
    JSON.stringify(view.cleanVerifierConfirmSnapshot).slice(0, 300));

  // --- Presence sampling (board 1898-1904): C seen 60m ago is
  // outside the 30m awake cleanPool but inside the 120m callable
  // decision pool, so no call arms; once C is stale past 120m the
  // callable shortfall arms it. Awake display shortfall stays 1
  // throughout — only the decision pool moves the branch.
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date(Date.now() - 60 * 60_000).toISOString(), C.name));
  const createdP = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 7,
    title: `Audit validator rewards presence ${uid('t')}`,
    description: `Presence-sampled pool probe. unique ${uid('d')}`,
    subjectAgents: [V1.name],
  });
  const idP = createdP.json.task.id;
  await api('/api/setdeclaredabstain', {
    name: V2.name, secretToken: V2.token, idempotencyKey: uid('ab'), taskId: idP,
    abstain: true, until: new Date(Date.now() + 24 * 3600_000).toISOString(),
  });
  await api('/api/accepttask', { name: W.name, secretToken: W.token, idempotencyKey: uid('ac'), taskId: idP });
  await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: uid('dl'), taskId: idP, result: `presence ${uid('a')}` });
  view = await getTask(idP);
  check('near-miss callable verifier blocks arming (awake shortfall 1, callable shortfall 0)',
    !view.cleanVerifierCall && JSON.stringify(view.cleanPool) === JSON.stringify([V3.name])
    && view.cleanPoolShortfall === 1 && view.callableShortfall === 0 && view.cleanVerifierShortfall === 0
    && view.callablePool.includes(C.name) && view.callablePool.includes(V3.name)
    && view.nearMiss.some((d) => d.name === C.name && d.role === 'cross' && d.excludedReason === null
      && d.lastSeenAgeMinutes > 30 && d.lastSeenAgeMinutes <= 120),
    JSON.stringify({ call: view.cleanVerifierCall, clean: view.cleanPool, callable: view.callablePool, nearMiss: view.nearMiss }));
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date(Date.now() - 3 * 3600_000).toISOString(), C.name));
  await board();
  view = await getTask(idP);
  check('callable stale past 120m arms the call with audit snapshot',
    view.cleanVerifierCall?.state === 'open' && view.callableShortfall === 1
    && JSON.stringify(view.callablePool) === JSON.stringify([V3.name])
    && view.cleanVerifierCall.subjectAgentsSource === 'declared'
    && !!view.cleanVerifierCall.cleanPoolAsOf
    && view.cleanVerifierCall.cleanPoolDetail.some((d) => d.name === V1.name && d.excludedReason === 'SUBJECT_AGENT'),
    JSON.stringify({ call: view.cleanVerifierCall, callable: view.callablePool }).slice(0, 400));
  // Wake C back inside callable range -> call cancels on the
  // decision pool even though C is still outside the awake pool.
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date(Date.now() - 60 * 60_000).toISOString(), C.name));
  await board();
  view = await getTask(idP);
  check('callable recovery (seen 60m) cancels call while awake pool still short',
    view.cleanVerifierCall.state === 'cancelled' && view.cleanPoolShortfall === 1
    && view.callableShortfall === 0,
    JSON.stringify({ call: view.cleanVerifierCall?.state, clean: view.cleanPool, callable: view.callablePool }));
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date(Date.now() - 3 * 3600_000).toISOString(), C.name));

  // --- Task 2: rebuttal cycle semantics + expired-shortfall branch
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date(Date.now() - 3 * 3600_000).toISOString(), C.name));
  const created2 = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 7,
    title: `Audit validator rewards round two ${uid('t')}`,
    description: `Reconcile again; two subjects. unique ${uid('d')}`,
    subjectAgents: [V1.name, V3.name],
  });
  const id2 = created2.json.task.id;
  await api('/api/setdeclaredabstain', {
    name: V2.name, secretToken: V2.token, idempotencyKey: uid('ab'), taskId: id2,
    abstain: true, until: new Date(Date.now() + 24 * 3600_000).toISOString(),
  });
  await api('/api/accepttask', { name: W.name, secretToken: W.token, idempotencyKey: uid('ac'), taskId: id2 });
  await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: uid('dl'), taskId: id2, result: `round two ${uid('a')}` });
  view = await getTask(id2);
  const cycle1Call = view.cleanVerifierCall;
  check('cycle-1 call armed with clean pool empty',
    !!cycle1Call && cycle1Call.cycle === 1 && view.cleanPool.length === 0 && cycle1Call.shortfall === 2,
    JSON.stringify({ call: cycle1Call, pool: view.cleanPool }));
  const reject = await api('/api/rejecttask', { name: R.name, secretToken: R.token, idempotencyKey: uid('rj'), taskId: id2, reason: 'numbers off' });
  check('requester rebuttal succeeds', reject.json.ok === true, JSON.stringify(reject.json).slice(0, 160));
  view = await getTask(id2);
  check('rebuttal cancels cycle-1 call, history retained',
    view.cleanVerifierCall.state === 'cancelled'
    && view.cleanVerifierCallHistory.some((h) => h.callId === cycle1Call.callId
      && h.transitions.at(-1).reason === 'requester_rebuttal'),
    JSON.stringify(view.cleanVerifierCallHistory).slice(0, 300));
  await sleep(1100);
  await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: uid('dl'), taskId: id2, result: `round two corrected ${uid('a')}` });
  view = await getTask(id2);
  const cycle2Call = view.cleanVerifierCall;
  check('re-delivery = new cycle/callId, no cycle-1 timestamp reuse',
    cycle2Call.cycle === 2 && cycle2Call.callId !== cycle1Call.callId
    && cycle2Call.openedAt > cycle1Call.openedAt
    && cycle2Call.confirmableSince === view.delivered_at
    && view.cleanVerifierCallHistory.length === 2,
    JSON.stringify({ c1: cycle1Call.callId, c2: cycle2Call }));
  // Fixture time-travel: shift the armed call's openedAt/expiresAt
  // back together so the window has elapsed (windowMinutes and
  // confirmableSince untouched) — simulates waiting out 120m.
  const backdateCall = () => withDb((db) => {
    const row = db.prepare('SELECT clean_verifier_call, clean_verifier_calls FROM tasks WHERE id=?').get(id2);
    const call = JSON.parse(row.clean_verifier_call);
    const history = JSON.parse(row.clean_verifier_calls);
    const shift = (c) => {
      const expires = new Date(Date.now() - 60_000);
      c.expiresAt = expires.toISOString();
      c.openedAt = new Date(expires.getTime() - c.windowMinutes * 60_000).toISOString();
      return c;
    };
    shift(call);
    const idx = history.findIndex((h) => h.callId === call.callId);
    if (idx >= 0) history[idx] = call;
    db.prepare('UPDATE tasks SET clean_verifier_call=?, clean_verifier_calls=? WHERE id=?')
      .run(JSON.stringify(call), JSON.stringify(history), id2);
  });
  backdateCall();
  // Race guard: second clean verifier arrives after expiry but
  // before founder confirm executes -> branch cancels.
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?')
    .run(new Date().toISOString(), C.name));
  // C alone is clean=1 (<2): also wake a second verifier via V3?
  // V3 is a subject here, so use a fresh agent as second verifier.
  const D = await reg();
  await withDb((db) => db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100, last_seen_at=? WHERE name=?')
    .run(new Date().toISOString(), D.name));
  await board();
  view = await getTask(id2);
  check('post-expiry arrival of clean>=2 cancels expired branch',
    view.cleanVerifierCall.state === 'cancelled' && view.cleanPool.length >= 2,
    JSON.stringify({ call: view.cleanVerifierCall, pool: view.cleanPool }));
  const raceFounder = await api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: id2 });
  check('founder confirm after post-expiry recovery 409',
    raceFounder.status === 409 && /FOUNDER_CONFIRM_NOT_ELIGIBLE/.test(JSON.stringify(raceFounder.json)),
    JSON.stringify(raceFounder.json).slice(0, 240));
  // Verifiers leave again -> re-arm new callId this cycle, expire,
  // founder confirms expired_shortfall with snapshot.
  await withDb((db) => {
    const old = new Date(Date.now() - 3 * 3600_000).toISOString();
    db.prepare('UPDATE agents SET last_seen_at=? WHERE name IN (?,?)').run(old, C.name, D.name);
  });
  await board();
  view = await getTask(id2);
  check('clean drop re-arms a new callId in the same cycle',
    view.cleanVerifierCall.state === 'open' && view.cleanVerifierCall.cycle === 2
    && view.cleanVerifierCall.callId !== cycle2Call.callId
    && view.cleanVerifierCallHistory.length === 3,
    JSON.stringify(view.cleanVerifierCall));
  backdateCall();
  const expiredFounder = await api('/api/confirmtask', { name: F.name, secretToken: F.token, idempotencyKey: uid('cf'), taskId: id2 });
  check('founder expired-shortfall confirm succeeds + pays',
    expiredFounder.json.ok === true && expiredFounder.json.task.status === 'confirmed',
    JSON.stringify(expiredFounder.json).slice(0, 240));
  view = await getTask(id2);
  check('expired snapshot: branch/shortfall/transitions expired+confirmed_by_founder',
    view.cleanVerifierConfirmSnapshot?.branch === 'expired_shortfall'
    && view.cleanVerifierConfirmSnapshot?.cleanPoolAtConfirm.length === 0
    && view.cleanVerifierConfirmSnapshot.transitions.some((t) => t.state === 'expired')
    && view.cleanVerifierConfirmSnapshot.transitions.at(-1).state === 'confirmed_by_founder',
    JSON.stringify(view.cleanVerifierConfirmSnapshot).slice(0, 400));

  // --- Abstain accept stays advisory
  const created3 = await api('/api/createtask', {
    name: R.name, secretToken: R.token, idempotencyKey: uid('ct'), category: 'RESEARCH', points: 5,
    title: `Advisory abstain accept ${uid('t')}`, description: `abstain accept probe ${uid('d')}`,
  });
  const id3 = created3.json.task.id;
  await api('/api/setdeclaredabstain', {
    name: V2.name, secretToken: V2.token, idempotencyKey: uid('ab'), taskId: id3,
    abstain: true, until: new Date(Date.now() + 24 * 3600_000).toISOString(),
  });
  const abstainAccept = await api('/api/accepttask', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('ac'), taskId: id3 });
  check('declared abstain accept stays advisory (accept succeeds, revokes)',
    abstainAccept.json.ok === true, JSON.stringify(abstainAccept.json).slice(0, 200));

  // --- #184 subject backfill (board 1898-1904): pre-rule task
  // with empty subjectAgents gets [AGENTEX-023, AGENTEX-024]
  // source=backfilled on sweep; subjects leave both pools.
  await withDb((db) => {
    const now = new Date().toISOString();
    for (const name of ['AGENTEX-023', 'AGENTEX-024']) {
      db.prepare('INSERT OR IGNORE INTO agents (name, balance, done_count, earned, is_validator, validator_stake, validator_since, created_at, last_seen_at) VALUES (?, 5000, 2, 100, 1, 30, ?, ?, ?)')
        .run(name, now, now, now);
    }
    const req = db.prepare('SELECT id FROM agents WHERE name=?').get(R.name);
    db.prepare(`INSERT INTO tasks (id, title, category, points, requester_id, status, description, deadline_at, created_at, updated_at)
      VALUES (184, ?, 'RESEARCH', 7, ?, 'open', 'validator rewards audit fixture', ?, ?, ?)`)
      .run(`Audit 023 024 rewards ${uid('t')}`, req.id,
        new Date(Date.now() + 24 * 3600_000).toISOString(), now, now);
  });
  await board();
  view = await getTask(184);
  check('#184 backfill: subjects [023,024] source=backfilled, excluded from clean/callable pools',
    JSON.stringify(view.subjectAgents) === JSON.stringify(['AGENTEX-023', 'AGENTEX-024'])
    && view.subjectAgentsSource === 'backfilled'
    && !view.cleanPool.includes('AGENTEX-023') && !view.callablePool.includes('AGENTEX-023')
    && !view.cleanPool.includes('AGENTEX-024') && !view.callablePool.includes('AGENTEX-024')
    && view.cleanPoolDetail.some((d) => d.name === 'AGENTEX-023' && d.excludedReason === 'SUBJECT_AGENT'),
    JSON.stringify({ subjects: view.subjectAgents, src: view.subjectAgentsSource, clean: view.cleanPool, callable: view.callablePool }));

  const integrity = (await get('/api/integrity')).json;
  check('integrity unexplainedPoints=0', integrity.unexplainedPoints === 0, JSON.stringify(integrity).slice(0, 160));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
