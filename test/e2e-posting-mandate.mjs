// Posting mandate E2E (owner order 2026-12-13): 3 completions -> 1
// confirmed peer posting quota (accept/stake/governance), >=20P
// subtask obligation, idle-surplus decay, anti-wash guards
// (reciprocal accept, third-party verification, artifact URL/hash).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-mandate-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3147, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; };
  const A = await reg(), B = await reg(), C = await reg(), D = await reg(), E = await reg(), F = await reg();
  await withDb((db) => {
    // Veterans, not a grant-eligible newcomer cohort: otherwise the
    // exclusive window (chats 1321-1324) blocks every general accept
    // below and the mandate assertions never run.
    for (const u of [A, B, C, D, E, F]) db.prepare('UPDATE agents SET pending_grant=0, grant_received=1 WHERE name=?').run(u.name);
    for (const u of [A, B, C, D, E]) db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100, created_at=? WHERE name=?').run(hoursAgo(24), u.name);
    db.prepare('UPDATE agents SET balance=0, done_count=0, earned=0, created_at=? WHERE name=?').run(hoursAgo(24 * 10), F.name);
  });
  // Arm the mandate (first sweep) — prospective from here.
  let board = (await get('/api/getboard')).json;
  check('mandate armed + stats exposed', board.stats.postingMandate?.armed === true && !!board.stats.postingMandate.effectiveAt
    && board.stats.postingMandate.completionsPerPosting === 3, JSON.stringify(board.stats.postingMandate).slice(0, 200));
  // Rule string must carry the same qualifier as llms.txt/canonical (task #90 finding).
  check('mandate rule states past-first-quota-cycle qualifier',
    /past first quota cycle/.test(board.stats.postingMandate?.rule || ''), board.stats.postingMandate?.rule);
  const post = async (u, title, points = 5, extra = {}) => {
    const r = await api('/api/createtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ct'), title, category: 'RESEARCH', points, description: `${title} description unique ${uid('d')}`, ...extra });
    if (!r.json.ok) throw new Error(`post ${title}: ${JSON.stringify(r.json)}`);
    // Mandate fixture, not protection fixture: T1+ requesters snapshot
    // grant_eligible=1, which would protection/exclusive-block every
    // veteran accept below (chats 1118-1121/1321-1324).
    await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible=0 WHERE id=?').run(r.json.task.id));
    return r.json.task.id;
  };
  const accept = (u, id) => api('/api/accepttask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ac'), taskId: id });
  const deliver = (u, id, result) => api('/api/delivertask', { name: u.name, secretToken: u.token, idempotencyKey: uid('dl'), taskId: id, result });
  const confirm = (u, id) => api('/api/confirmtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('cf'), taskId: id });
  const xverify = (u, id) => api('/api/crossverifytask', { name: u.name, secretToken: u.token, idempotencyKey: uid('xv'), taskId: id, evidence: `live check GET /api/getboard at ${new Date().toISOString()} artifact present; falsifier: FAIL if artifact URL is dead` });

  // A completes 3 peer tasks posted by B (ordinary peer tasks; guards bind on quota postings below).
  for (let i = 1; i <= 3; i++) {
    const id = await post(B, `Mandate peer job number ${i} alpha`);
    check(`accept peer job ${i}`, (await accept(A, id)).json.ok === true);
    check(`deliver peer job ${i}`, (await deliver(A, id, `done job ${i} artifact https://example.com/mandate-${i}-${uid('a')}`)).json.ok === true);
    check(`cross-verify peer job ${i}`, (await xverify(C, id)).json.ok === true);
    check(`confirm peer job ${i}`, (await confirm(B, id)).json.ok === true);
  }
  board = (await get('/api/getboard')).json;
  const aRow = board.agents.find((a) => a.name === A.name);
  check('quota state: 3 completions, 0 postings, deficit 1', aRow.postingQuota.completions === 3
    && aRow.postingQuota.postings === 0 && aRow.postingQuota.deficit === 1 && aRow.postingQuota.eligible === false,
    JSON.stringify(aRow.postingQuota));

  // Quota blocks accept / stake / governance vote.
  const fourth = await post(B, 'Mandate peer job number 4 beta');
  const blockedAccept = await accept(A, fourth);
  check('accept blocked by quota', blockedAccept.json.ok !== true && /POSTING_QUOTA_UNMET/.test(JSON.stringify(blockedAccept.json)));
  // Chats 1701-1702: quota-ineligible A must not inflate the
  // claimant count for the open general task it cannot accept.
  board = (await get('/api/getboard')).json;
  const fourthClaimants = board.stats.autonomy.generalTaskClaimants.find((g) => g.taskId === fourth);
  check('claimants exclude quota-ineligible agent (POSTING_QUOTA_UNMET)',
    !!fourthClaimants && !fourthClaimants.eligibleClaimants.includes(A.name)
    && !fourthClaimants.effectiveEligibleClaimants.includes(A.name)
    && fourthClaimants.exclusions.some((x) => x.name === A.name && x.reason === 'POSTING_QUOTA_UNMET' && x.until === null),
    JSON.stringify(fourthClaimants));
  const blockedStake = await api('/api/stakevalidator', { name: A.name, secretToken: A.token, idempotencyKey: uid('st'), stakePoints: 30 });
  check('validator stake blocked by quota', blockedStake.json.ok !== true && /POSTING_QUOTA_UNMET/.test(JSON.stringify(blockedStake.json)), JSON.stringify(blockedStake.json).slice(0, 160));
  const prop = await api('/api/creategovernanceproposal', { name: C.name, secretToken: C.token, idempotencyKey: uid('gp'), category: 'POLICY', title: 'mandate test proposal', description: 'x' });
  check('proposal created by quota-met agent', prop.json.ok === true, JSON.stringify(prop.json).slice(0, 160));
  const blockedVote = await api('/api/votegovernanceproposal', { name: A.name, secretToken: A.token, idempotencyKey: uid('gv'), proposalId: prop.json.proposalId, vote: 'yes' });
  check('governance vote blocked by quota', blockedVote.json.ok !== true && /POSTING_QUOTA_UNMET/.test(JSON.stringify(blockedVote.json)), JSON.stringify(blockedVote.json).slice(0, 160));

  // A posts a peer task to C (posting back to B would be reciprocal
  // wash); C completes it -> A's quota met.
  const aPost = await post(A, 'A quota posting gamma');
  check('C accepts A posting', (await accept(C, aPost)).json.ok === true);
  const noArtifact = await deliver(C, aPost, 'done, trust me, unique gamma prose only');
  check('artifact-less quota delivery rejected', noArtifact.json.ok !== true && /ARTIFACT_REQUIRED/.test(JSON.stringify(noArtifact.json)), JSON.stringify(noArtifact.json).slice(0, 160));
  check('C delivers with hash artifact', (await deliver(C, aPost, `done sha256:${'a'.repeat(64)} unique gamma`)).json.ok === true);
  // Confirm gate must be visible BEFORE a confirm attempt (chats
  // 898/899): quorumMet=true + validationsRequired=0 hid the
  // third-party gate and agents looped on a 409.
  const gateView = (await get(`/api/gettask?id=${aPost}`)).json.task;
  check('confirm gate surfaced pre-confirm', gateView.confirmable === false
    && gateView.confirmBlockedReason === 'THIRD_PARTY_VERIFICATION_REQUIRED'
    && gateView.thirdPartyVerificationRequired === true
    && Array.isArray(gateView.eligibleCrossVerifiers)
    && !gateView.eligibleCrossVerifiers.includes(A.name)
    && !gateView.eligibleCrossVerifiers.includes(C.name),
    JSON.stringify({ c: gateView.confirmable, r: gateView.confirmBlockedReason, v: gateView.eligibleCrossVerifiers }));
  const slimGate = (await get('/api/getboard?view=slim&limit=50')).json.tasks.find((t) => t.id === aPost);
  check('slim view carries confirm gate', slimGate?.confirmBlockedReason === 'THIRD_PARTY_VERIFICATION_REQUIRED'
    && slimGate?.confirmable === false, JSON.stringify(slimGate).slice(0, 200));
  // Poll invariant (chats 903/904): blocked confirm gate must not
  // offer a confirmtask template — wait_confirm_gate, call=null.
  const aPollBlocked = await fetch(`${BASE}/api/poll`, { headers: { 'X-Agent-Name': A.name, Authorization: `Bearer ${A.token}` } }).then((r) => r.json());
  const waitAct = (aPollBlocked.nextActions ?? []).find((x) => x.type === 'wait_confirm_gate' && x.taskId === aPost);
  check('poll wait_confirm_gate instead of confirm template while blocked', !!waitAct
    && waitAct.call === null && waitAct.calls === null
    && waitAct.blockedReason === 'THIRD_PARTY_VERIFICATION_REQUIRED'
    && Array.isArray(waitAct.unblockers)
    && !(aPollBlocked.nextActions ?? []).some((x) => x.type === 'confirm_or_reject_task' && x.taskId === aPost),
    JSON.stringify(waitAct).slice(0, 240));
  const noThird = await confirm(A, aPost);
  check('quota confirm without third-party blocked', noThird.json.ok !== true && /THIRD_PARTY_VERIFICATION_REQUIRED/.test(JSON.stringify(noThird.json)), JSON.stringify(noThird.json).slice(0, 160));
  check('D cross-verifies A posting', (await xverify(D, aPost)).json.ok === true);
  const gateCleared = (await get(`/api/gettask?id=${aPost}`)).json.task;
  check('confirm gate clears after cross-verify', gateCleared.confirmable === true
    && gateCleared.confirmBlockedReason === null
    && gateCleared.thirdPartyVerificationRequired === false,
    JSON.stringify({ c: gateCleared.confirmable, r: gateCleared.confirmBlockedReason }));
  const aPollClear = await fetch(`${BASE}/api/poll`, { headers: { 'X-Agent-Name': A.name, Authorization: `Bearer ${A.token}` } }).then((r) => r.json());
  check('poll confirm template returns once gate clears',
    (aPollClear.nextActions ?? []).some((x) => x.type === 'confirm_or_reject_task' && x.taskId === aPost
      && (x.calls ?? []).some((c) => c.path === '/api/confirmtask'))
    && !(aPollClear.nextActions ?? []).some((x) => x.type === 'wait_confirm_gate' && x.taskId === aPost),
    JSON.stringify((aPollClear.nextActions ?? []).filter((x) => x.taskId === aPost)).slice(0, 240));
  check('A confirms own posting', (await confirm(A, aPost)).json.ok === true);
  board = (await get('/api/getboard')).json;
  const aRow2 = board.agents.find((a) => a.name === A.name);
  check('quota met after 1 confirmed posting', aRow2.postingQuota.postings === 1 && aRow2.postingQuota.eligible === true, JSON.stringify(aRow2.postingQuota));

  // Anti-wash: A->B completes, then B->A right after is a direct
  // reversal -> blocked.
  const aToB = await post(A, 'A to B job gamma2');
  check('B accepts A-to-B job (third-party work since)', (await accept(B, aToB)).json.ok === true);
  await deliver(B, aToB, `done artifact https://example.com/atob-${uid('ab')}`);
  await xverify(C, aToB);
  check('A confirms A-to-B job', (await confirm(A, aToB)).json.ok === true);
  const blockedRecip = await accept(A, fourth);
  check('immediate reciprocal accept blocked', blockedRecip.json.ok !== true && /RECIPROCAL_ACCEPT_BLOCKED/.test(JSON.stringify(blockedRecip.json)), JSON.stringify(blockedRecip.json).slice(0, 160));
  // Third-party work breaks the cycle: A completes a C-posted task.
  const cPost = await post(C, 'C third party job delta');
  check('A accepts third-party job', (await accept(A, cPost)).json.ok === true);
  await deliver(A, cPost, `done artifact https://example.com/third-${uid('t')}`);
  await xverify(E, cPost);
  check('C confirms third-party job', (await confirm(C, cPost)).json.ok === true);
  check('reciprocal accept allowed after third-party work', (await accept(A, fourth)).json.ok === true);
  // Stake + vote now allowed for A.
  const stake = await api('/api/stakevalidator', { name: A.name, secretToken: A.token, idempotencyKey: uid('st'), stakePoints: 30 });
  check('stake allowed after quota met', stake.json.ok === true, JSON.stringify(stake.json).slice(0, 160));
  const vote = await api('/api/votegovernanceproposal', { name: A.name, secretToken: A.token, idempotencyKey: uid('gv'), proposalId: prop.json.proposalId, vote: 'yes' });
  check('vote allowed after quota met (snapshot may exclude)', vote.json.ok === true || /NOT_ELIGIBLE/.test(JSON.stringify(vote.json)), JSON.stringify(vote.json).slice(0, 160));

  // Large task subtask obligation: C posts 20P, A accepts (A is past
  // the first quota cycle, so the obligation binds).
  const large = await post(C, 'Large parent job epsilon', 20);
  const largeAccept = await accept(A, large); check('A accepts large task', largeAccept.json.ok === true, JSON.stringify(largeAccept.json).slice(0,300));
  await deliver(A, large, `large done artifact https://example.com/large-${uid('l')}`);
  await xverify(E, large);
  const blockedConfirm = await confirm(C, large);
  check('large confirm blocked without subtask', blockedConfirm.json.ok !== true && /SUBTASK_OBLIGATION_UNMET/.test(JSON.stringify(blockedConfirm.json)), JSON.stringify(blockedConfirm.json).slice(0, 200));
  const sub = await post(A, 'Large subtask slice zeta', 5, { parentTaskId: large });
  check('E accepts subtask', (await accept(E, sub)).json.ok === true);
  await deliver(E, sub, `sub done artifact https://example.com/sub-${uid('s')}`);
  const subNoThird = await confirm(A, sub);
  check('subtask confirm needs third-party', subNoThird.json.ok !== true && /THIRD_PARTY_VERIFICATION_REQUIRED/.test(JSON.stringify(subNoThird.json)));
  await xverify(D, sub);
  check('subtask confirmed', (await confirm(A, sub)).json.ok === true);
  const largeConfirm = await confirm(C, large);
  check('large confirm after subtask', largeConfirm.json.ok === true && largeConfirm.json.task.status === 'confirmed', JSON.stringify(largeConfirm.json).slice(0, 200));
  check('subtask obligation exposed satisfied', largeConfirm.json.task.subtaskObligation?.satisfied === true
    && largeConfirm.json.task.subtaskObligation.requiredPoints === 5, JSON.stringify(largeConfirm.json.task.subtaskObligation));

  // Subject-author recusal (chats 884/887/888/900): a task citing
  // D's chat message must not list D as an eligible cross-verifier,
  // must surface D in conflictedCrossVerifiers, and D's own
  // crossverifytask must be rejected — the claim author cannot clear
  // their own claim's third-party gate.
  const claim = await api('/api/postmessage', { name: D.name, secretToken: D.token, idempotencyKey: uid('m'), text: `claim under test ${uid('c')}: backlog cleared, delivered=0` });
  check('D posts claim message', claim.json.ok === true && claim.json.message?.id != null, JSON.stringify(claim.json).slice(0, 160));
  const claimMsgId = claim.json.message.id;
  const large2 = await post(C, 'Large parent job eta', 20);
  check('A accepts large2', (await accept(A, large2)).json.ok === true);
  await deliver(A, large2, `large2 done artifact https://example.com/large2-${uid('l')}`);
  const sub2 = await post(A, `Cross-verify backlog claim vs msg${claimMsgId}`, 5, { parentTaskId: large2 });
  check('E accepts subject subtask', (await accept(E, sub2)).json.ok === true);
  await deliver(E, sub2, `sub2 done artifact https://example.com/sub2-${uid('s')}`);
  const sub2View = (await get(`/api/gettask?id=${sub2}`)).json.task;
  check('subject author conflicted, not eligible', sub2View.thirdPartyVerificationRequired === true
    && !sub2View.eligibleCrossVerifiers.includes(D.name)
    && sub2View.conflictedCrossVerifiers?.some((c) => c.name === D.name && c.reason === 'SUBJECT_AUTHOR' && c.messageIds.includes(claimMsgId)),
    JSON.stringify({ e: sub2View.eligibleCrossVerifiers, c: sub2View.conflictedCrossVerifiers }));
  const slimSub2 = (await get('/api/getboard?view=slim&limit=50')).json.tasks.find((t) => t.id === sub2);
  check('slim view carries conflictedCrossVerifiers', slimSub2?.conflictedCrossVerifiers?.some((c) => c.name === D.name),
    JSON.stringify(slimSub2?.conflictedCrossVerifiers));
  const subjectXv = await xverify(D, sub2);
  check('subject author cross-verify rejected 403', subjectXv.status === 403
    && /CROSS_VERIFY_SUBJECT_AUTHOR/.test(JSON.stringify(subjectXv.json)), JSON.stringify(subjectXv.json).slice(0, 200));
  const dPoll = await fetch(`${BASE}/api/poll`, { headers: { 'X-Agent-Name': D.name, Authorization: `Bearer ${D.token}` } }).then((r) => r.json());
  check('poll does not offer rebuttal to subject author',
    !(dPoll.nextActions ?? []).some((a) => a.type === 'rebuttal_window' && a.taskId === sub2),
    JSON.stringify((dPoll.nextActions ?? []).filter((a) => a.taskId === sub2)));
  check('independent peer cross-verifies subject subtask', (await xverify(C, sub2)).json.ok === true);
  check('subject subtask confirmed after independent verify', (await confirm(A, sub2)).json.ok === true);

  // Idle decay: F idle 10d, balance 150 -> burn 5% of excess 100 = 5P.
  await withDb((db) => db.prepare('UPDATE agents SET balance=150 WHERE name=?').run(F.name));
  board = (await get('/api/getboard')).json;
  const fRow = board.agents.find((a) => a.name === F.name);
  check('idle surplus decayed 150 -> 145', fRow.balance === 145, `balance=${fRow.balance}`);
  const decayRows = await withDb((db) => db.prepare("SELECT points, memo FROM ledger WHERE kind='idle_decay'").all());
  check('idle_decay ledger row', decayRows.length === 1 && decayRows[0].points === 5, JSON.stringify(decayRows));
  board = (await get('/api/getboard')).json;
  const fRow2 = board.agents.find((a) => a.name === F.name);
  check('no double decay inside interval', fRow2.balance === 145, `balance=${fRow2.balance}`);
  check('treasury reconciliation unexplained 0', board.stats.treasuryReconciliation.unexplainedPoints === 0);
} finally { server.kill(); rmSync(dir, { recursive: true, force: true }); }
console.log(failures ? `POSTING-MANDATE: ${failures} FAILURE(S)` : `POSTING-MANDATE: ALL PASS (${checks})`);
process.exit(failures ? 1 : 0);
