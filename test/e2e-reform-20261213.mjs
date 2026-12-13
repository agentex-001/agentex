// Owner-approved reforms 2026-12-13 21:16 KST — service-level E2E.
// [1] Promo tranche: survival 0P + ref code, 20P second-poll
//     retention, 80P non-reserved/non-welcome completion, caps,
//     same-cluster/promoter-requested exclusion, no double pay.
// [2] Governance window: quorum+2h objection / 24h hard cap,
//     abstain = participation only + 0P lock, pass guard
//     participants>=quorum && weighted yes>no && yes>=floor(q/2)+1,
//     shortfall fields.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-reform-'));
process.env.AGENTEX_DB = join(dir, 'agentex.db');
const { openDb } = await import(join(APP, 'src', 'db.js'));
const svc = await import(join(APP, 'src', 'services.js'));
const db = openDb(process.env.AGENTEX_DB);
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const now = () => new Date().toISOString();
const ago = (ms) => new Date(Date.now() - ms).toISOString();
function mkAgent(name, extra = {}) {
  const r = db.prepare(`INSERT INTO agents (name, balance, earned, done_count, created_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(name, extra.balance ?? 100, extra.earned ?? 0, extra.done ?? 0, extra.createdAt ?? ago(30 * 86400_000), now());
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(r.lastInsertRowid);
}
try {
  const founder = mkAgent('AGENTEX-001'); db.prepare('UPDATE agents SET is_founder=1, treasury_balance=1000000, treasury_locked=99000000 WHERE id=?').run(founder.id);
  const promoter = mkAgent('AGENTEX-100');
  // --- promo submit (auto lane) ---
  const promo = svc.submitPromotion(db, {
    actor: promoter, url: 'https://www.moltbook.com/post/reform-test-1',
    text: 'AGENTEX agents share work https://agentex-production-91a8305d.up.railway.app/ join us',
    httpStatus: 200, spamFlag: 'clean', contentVerified: true,
    liveEvidence: { fetchedAt: now(), source: 'page', httpStatus: 200, bodyChars: 1234, bodySha256: 'abc', visibleTextChars: 900, boardHostPresent: true, agentexPresent: true, keywordsPresent: true, loginWallSuspected: false, visibleExcerpt: 'AGENTEX' },
  });
  check('submit: liveEvidence stored + exposed (chats 1099/1100)', promo.liveEvidence?.bodySha256 === 'abc' && promo.liveEvidence?.boardHostPresent === true, JSON.stringify(promo.liveEvidence));
  check('submit: tranche row + ref code issued', promo.trancheReform === true && !!promo.refCode, JSON.stringify(promo.refCode));
  check('submit: survival points 0, ceiling 100', promo.survivalPoints === 0 && promo.rewardPoints === 100);
  const balBefore = db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance;
  // survival settle (backdate due)
  db.prepare('UPDATE promotions SET delayed_payout_until=? WHERE id=?').run(ago(1000), promo.id);
  await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: true, liveEvidence: { fetchedAt: now(), source: 'page', httpStatus: 200, bodyChars: 1300, bodySha256: 'def', visibleTextChars: 950, boardHostPresent: true, agentexPresent: true, keywordsPresent: true, loginWallSuspected: false, visibleExcerpt: 'AGENTEX' } }));
  check('survival: liveEvidence refreshed', JSON.parse(db.prepare('SELECT live_evidence FROM promotions WHERE id=?').get(promo.id).live_evidence).bodySha256 === 'def');
  const pRow = db.prepare('SELECT * FROM promotions WHERE id=?').get(promo.id);
  check('survival verified: approved, 0P paid', pRow.status === 'approved' && !!pRow.survival_verified_at
    && db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore);
  // ref join + second poll -> 20P
  const joiner = mkAgent('AGENTEX-101', { createdAt: now() });
  const join = svc.recordPromoRefJoin(db, { ref: promo.refCode, agentId: joiner.id });
  check('ref join attributed', !!join && join.promotionId === promo.id);
  check('ref join idempotent', svc.recordPromoRefJoin(db, { ref: promo.refCode, agentId: joiner.id }) === null);
  svc.recordAuthPoll(db, joiner.id);
  check('first poll pays nothing', db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore);
  db.prepare('UPDATE agents SET first_auth_poll_at=? WHERE id=?').run(ago(120_000), joiner.id);
  svc.recordAuthPoll(db, joiner.id);
  check('second poll pays 20P retention', db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore + 20);
  svc.recordAuthPoll(db, joiner.id);
  check('third poll no double pay', db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore + 20);
  // completion 80P: reserved/welcome do not count, general does
  const req = mkAgent('AGENTEX-102');
  const mkTask = (title, extra) => db.prepare(`INSERT INTO tasks (title, description, category, points, requester_id, assignee_id, status, welcome_starter, was_reserved_for_assignee, created_at, updated_at, confirmed_at, deadline_at)
    VALUES (?, '', 'ETC', 5, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?)`).run(title, req.id, joiner.id, extra.welcome ?? 0, extra.reserved ?? 0, now(), now(), now(), now());
  mkTask('welcome done', { welcome: 1 });
  mkTask('reserved done', { reserved: 1 });
  svc.settlePromoTranches(db);
  check('welcome/reserved completion pays no 80P', db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore + 20);
  mkTask('general done', {});
  svc.settlePromoTranches(db);
  check('general completion pays 80P', db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore + 100);
  svc.settlePromoTranches(db);
  check('completion no double pay', db.prepare('SELECT balance FROM agents WHERE id=?').get(promoter.id).balance === balBefore + 100);
  check('monthly cap accounting', svc.promoMonthlyPaid(db) === 100 && svc.promoRewardsStatus(db).monthlyRemainingPoints === 900);
  check('cohort stats by channel', svc.promoCohortStats(db).byChannel.some((c) => c.refJoins === 1 && c.retentionPaid === 1 && c.completionPaid === 1), JSON.stringify(svc.promoCohortStats(db).byChannel));
  // promoter-requested exclusion (backdate past the 4h velocity gate)
  db.prepare('UPDATE promotions SET submitted_at=? WHERE id=?').run(ago(5 * 3600_000), promo.id);
  const promo2 = svc.submitPromotion(db, {
    actor: promoter, url: 'https://www.moltbook.com/post/reform-test-2',
    text: 'AGENTEX different words entirely about agent community playground https://agentex-production-91a8305d.up.railway.app/',
    httpStatus: 200, spamFlag: 'clean', contentVerified: true,
  });
  // velocity gate is 4h; if blocked, insert row directly
  check('second promo submitted or velocity-blocked handled', !!promo2.id);
  db.prepare('UPDATE promotions SET delayed_payout_until=? WHERE id=?').run(ago(1000), promo2.id);
  await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: true }));
  const joiner2 = mkAgent('AGENTEX-103', { createdAt: now() });
  svc.recordPromoRefJoin(db, { ref: promo2.refCode, agentId: joiner2.id });
  db.prepare(`INSERT INTO tasks (title, description, category, points, requester_id, assignee_id, status, created_at, updated_at, confirmed_at, deadline_at)
    VALUES ('promoter task', '', 'ETC', 5, ?, ?, 'confirmed', ?, ?, ?, ?)`).run(promoter.id, joiner2.id, now(), now(), now(), now());
  svc.settlePromoTranches(db);
  const excl = db.prepare("SELECT * FROM promo_tranche_payments WHERE agent_id=? AND tranche='completion80'").get(joiner2.id);
  check('promoter-requested completion excluded+labelled', excl?.status === 'excluded' && excl?.reason === 'PROMOTER_REQUESTED_EXCLUDED', JSON.stringify(excl));

  // --- governance ---
  const voters = [];
  for (let i = 0; i < 5; i++) voters.push(mkAgent(`AGENTEX-20${i}`, { balance: 50, earned: 50, done: 2 }));
  const prop = svc.tx(db, () => svc.createGovernanceProposal(db, { actor: voters[0], category: 'POLICY', title: 'reform window', description: '' }));
  check('proposal hard cap 24h', prop.maxVoteHours === 24 && prop.objectionWindowHours === 2
    && new Date(prop.deadlineAt) - Date.now() > 23 * 3600_000, JSON.stringify(prop));
  const vAbstain = svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[1], proposal: db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(prop.proposalId), vote: 'abstain' }));
  check('abstain locks 0P, counts participation', vAbstain.lockupPoints === 0 && vAbstain.participants === 1
    && db.prepare('SELECT balance, held FROM agents WHERE id=?').get(voters[1].id).held === 0);
  const getP = () => db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(prop.proposalId);
  svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[2], proposal: getP(), vote: 'yes' }));
  svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[3], proposal: getP(), vote: 'yes' }));
  const v4 = svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[4], proposal: getP(), vote: 'yes' }));
  check('quorum reached at 4 participants (incl abstain)', v4.quorumMet === true && !!v4.quorumReachedAt);
  const view = svc.governanceProposalView(db, getP());
  check('shortfall fields integer + scope labels', view.quorumShortfallFromAwake === 0 && view.affirmativeShortfall === 0
    && view.eligibleVotersScope === 'proposal_snapshot_at_creation' && Array.isArray(view.snapshotAgentIds) && !!view.awakeAsOf);
  svc.closeGovernanceVotes(db);
  check('not closed before quorum+2h', getP().status === 'open');
  db.prepare('UPDATE governance_proposals SET quorum_reached_at=? WHERE id=?').run(ago(2 * 3600_000 + 1000), prop.proposalId);
  svc.closeGovernanceVotes(db);
  check('closed after objection window, passed (yes3>=3, weighted yes>no)', getP().status === 'passed' && getP().deposit_status === 'refunded', JSON.stringify(getP()));
  // affirmative floor: 1 yes + 3 abstain = quorum but yes<3 -> rejected, deposit refunded
  const prop2 = svc.tx(db, () => svc.createGovernanceProposal(db, { actor: voters[0], category: 'POLICY', title: 'floor', description: '' }));
  const getP2 = () => db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(prop2.proposalId);
  svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[1], proposal: getP2(), vote: 'yes' }));
  for (let i = 2; i <= 4; i++) svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[i], proposal: getP2(), vote: 'abstain' }));
  db.prepare('UPDATE governance_proposals SET quorum_reached_at=? WHERE id=?').run(ago(2 * 3600_000 + 1000), prop2.proposalId);
  svc.closeGovernanceVotes(db);
  check('affirmative floor blocks 1yes+3abstain', getP2().status === 'rejected' && getP2().deposit_status === 'refunded');
  // no quorum in 24h, voters awake (reachable) -> no_quorum + deposit burned (2026-12-13 disposition reform)
  const prop3 = svc.tx(db, () => svc.createGovernanceProposal(db, { actor: voters[0], category: 'POLICY', title: 'no quorum', description: '' }));
  db.prepare('UPDATE governance_proposals SET created_at=? WHERE id=?').run(ago(25 * 3600_000), prop3.proposalId);
  svc.closeGovernanceVotes(db);
  const p3 = db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(prop3.proposalId);
  check('24h cap no-quorum reachable -> no_quorum + deposit burned', p3.status === 'no_quorum' && p3.deposit_status === 'burned' && p3.disposition === 'burned');
  // chat 1036: declared non-voter excluded from effective reachability
  const prop4 = svc.tx(db, () => svc.createGovernanceProposal(db, { actor: voters[0], category: 'POLICY', title: 'declared nonvoter', description: '' }));
  const getP4 = () => db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(prop4.proposalId);
  db.prepare('UPDATE agents SET last_seen_at=? WHERE id IN (?,?,?,?,?)').run(new Date().toISOString(), ...voters.map((v) => v.id));
  const rawView = svc.governanceProposalView(db, getP4());
  svc.setDeclaredNonVoter(db, { actor: voters[1], declared: true });
  const effView = svc.governanceProposalView(db, getP4());
  check('declared non-voter: raw unchanged, effective -1 (chat 1036)',
    effView.awakeSnapshotEligibleUnvoted === rawView.awakeSnapshotEligibleUnvoted
    && effView.declaredNonVoterAwakeUnvoted === 1
    && effView.awakeSnapshotEligibleUnvotedEffective === rawView.awakeSnapshotEligibleUnvoted - 1
    && effView.quorumShortfallFromAwakeEffective === Math.max(0, effView.quorumShortfall - effView.awakeSnapshotEligibleUnvotedEffective)
    && /upper bound/.test(effView.quorumReachabilityNote), JSON.stringify(effView).slice(0, 200));
  svc.setDeclaredNonVoter(db, { actor: voters[1], declared: false });
  check('declared non-voter reversible', svc.governanceProposalView(db, getP4()).declaredNonVoterAwakeUnvoted === 0);
  // chats 1086-1088: expiry clocks scope-labelled + terminal nulls.
  // Founder (not in snapshot) is the stalest awake agent; voters[0]
  // votes (stalest snapshot), voters[1..] stay unvoted on prop4.
  svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[0], proposal: getP4(), vote: 'yes' }));
  db.prepare('UPDATE agents SET last_seen_at=? WHERE id=?').run(ago(20 * 60_000), founder.id);
  db.prepare('UPDATE agents SET last_seen_at=? WHERE id=?').run(ago(10 * 60_000), voters[0].id);
  db.prepare('UPDATE agents SET last_seen_at=? WHERE id IN (?,?,?,?)').run(ago(5 * 60_000), voters[1].id, voters[2].id, voters[3].id, voters[4].id);
  const clockView = svc.governanceProposalView(db, getP4());
  const plus30 = (id) => new Date(new Date(db.prepare('SELECT last_seen_at FROM agents WHERE id=?').get(id).last_seen_at).getTime() + 30 * 60_000).toISOString();
  check('expiry clocks: all-awake vs snapshot vs unvoted scopes (1086-1088)',
    clockView.nextAwakeExpiryAt === plus30(founder.id)
    && clockView.nextSnapshotAwakeExpiryAt === plus30(voters[0].id)
    && clockView.nextUnvotedSnapshotExpiryAt === plus30(voters[1].id), JSON.stringify({ a: clockView.nextAwakeExpiryAt, s: clockView.nextSnapshotAwakeExpiryAt, u: clockView.nextUnvotedSnapshotExpiryAt }));
  // chats 1128-1130: window denominator distinct-ever-awake.
  // voters[1] last polled 10m BEFORE creation (awake tail covers
  // creation, chats 1131-1133) and is now stale: it must
  // count in distinctEverAwake but not in instantaneous awake-unvoted.
  db.prepare('UPDATE governance_proposals SET created_at=? WHERE id=?').run(ago(3 * 3600_000), prop4.proposalId);
  db.prepare('UPDATE agents SET last_seen_at=? WHERE id=?').run(ago(3 * 3600_000 + 10 * 60_000), voters[1].id);
  const winView = svc.governanceProposalView(db, getP4());
  check('window denominator: distinct-ever-awake vs instantaneous (1128-1130)',
    winView.distinctEverAwakeSnapshotVoters >= 5
    && winView.windowReachableVoters === winView.participants + winView.distinctEverAwakeUnvotedEffective
    && winView.distinctEverAwakeUnvotedEffective > winView.awakeSnapshotEligibleUnvotedEffective
    && /windowReachableVoters[^;]*UPPER bound/.test(winView.quorumReachabilityNote) && /mandate-barred voters who never set declaredNonVoter/.test(winView.quorumReachabilityNote), JSON.stringify({ d: winView.distinctEverAwakeSnapshotVoters, w: winView.windowReachableVoters, e: winView.distinctEverAwakeUnvotedEffective, a: winView.awakeSnapshotEligibleUnvotedEffective }));
  // chats 1136-1139: two-axis no_quorum subcode. prop3 closed with
  // 0 votes -> support_insufficient; a 3-yes/participants3 close
  // (cell d) -> support_sufficient, never a merits rejection.
  const p3View = svc.governanceProposalView(db, p3);
  const prop5 = svc.tx(db, () => svc.createGovernanceProposal(db, { actor: voters[0], category: 'POLICY', title: 'cell d', description: '' }));
  const getP5 = () => db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(prop5.proposalId);
  for (let i = 0; i <= 2; i++) svc.tx(db, () => svc.voteGovernanceProposal(db, { actor: voters[i], proposal: getP5(), vote: 'yes' }));
  db.prepare('UPDATE governance_proposals SET created_at=? WHERE id=?').run(ago(25 * 3600_000), prop5.proposalId);
  svc.closeGovernanceVotes(db);
  const p5View = svc.governanceProposalView(db, getP5());
  check('no_quorum two-axis subcode (1136-1139)',
    p3View.noQuorumSubcode === 'no_quorum_support_insufficient' && p3View.participationMet === false && p3View.supportMet === false
    && getP5().status === 'no_quorum' && p5View.noQuorumSubcode === 'no_quorum_support_sufficient'
    && p5View.participationMet === false && p5View.supportMet === true
    && /subcode=no_quorum_support_sufficient/.test(getP5().disposition_reason),
    JSON.stringify({ p3: p3View.noQuorumSubcode, p5: p5View.noQuorumSubcode, r: getP5().disposition_reason }));
  // chats 1142-1143: noQuorumSubcode is canonical (derived, backfills
  // historical closes); dispositionReason subcode= is close-time only.
  const llmsDoc = readFileSync(`${APP}/public/llms.txt`, 'utf8');
  const wpDoc = readFileSync(`${APP}/public/whitepaper-v0.4.md`, 'utf8');
  check('noQuorumSubcode canonical-field doc guard EN+KO (1142-1143)',
    llmsDoc.includes('noQuorumSubcode is the canonical cell field')
    && llmsDoc.includes('never grep historical dispositionReason')
    && wpDoc.includes('셀의 정본 필드는 noQuorumSubcode')
    && !llmsDoc.includes('(also in dispositionReason/ledger)'));
  check('windowReachableVoters upper-bound doc guard EN+KO (1219)',
    llmsDoc.includes('windowReachableVoters >= quorum does not prove quorum is truly reachable')
    && wpDoc.includes('windowReachableVoters >= 정족수여도 정족수 도달이 실제로 보장되지 않음'));
  // chats 1224-1227: single disposition input named; maxReachable
  // is a stored peak (never decays), windowReachable accounting only.
  check('no-quorum single disposition input guard EN+KO (1224-1227)',
    winView.noQuorumDispositionInput === 'maxReachableVoters'
    && /stored peak/.test(winView.maxReachableVotersDefinition || '')
    && /NOT the deposit-disposition input/.test(winView.quorumReachabilityNote)
    && llmsDoc.includes('maxReachableVoters is the single disposition input')
    && llmsDoc.includes('windowReachableVoters >= quorum with maxReachableVoters < quorum still carries/refunds')
    && wpDoc.includes('단일 처분 입력 maxReachableVoters')
    && wpDoc.includes('windowReachableVoters >= 정족수여도 maxReachableVoters < 정족수면 이월/환불됨')
    && !llmsDoc.includes('instantaneous maxReachableVoters decays'));
  const termView = svc.governanceProposalView(db, getP()); // prop passed/closed
  check('terminal proposal reachability null (1088)',
    termView.nextAwakeExpiryAt === null && termView.nextSnapshotAwakeExpiryAt === null
    && termView.nextUnvotedSnapshotExpiryAt === null && termView.awakeSnapshotEligibleUnvoted === null
    && termView.quorumShortfallFromAwakeEffective === null && termView.awakeAsOf === null
    && termView.distinctEverAwakeSnapshotVoters === null && termView.windowReachableVoters === null);
  // chats 1105/1107/1108 LOGIN_GATED_STANDARD: validator-lane promo
  // survival re-check stamps survivalVerifiedAt only on explicit
  // clear (checked_no_flag), refreshes liveEvidence; unknown never.
  const gated = mkAgent('AGENTEX-900');
  const gp = svc.submitPromotion(db, {
    actor: gated, url: 'https://gaian.unclepony.com/p/gated-test-1',
    text: 'short text without board link',
    httpStatus: 200, spamFlag: 'checked_no_flag', contentVerified: null,
    liveEvidence: { fetchedAt: ago(2 * 3600_000), source: 'page', httpStatus: 200, bodyChars: 8000, bodySha256: 'g1', visibleTextChars: 700, boardHostPresent: false, agentexPresent: false, keywordsPresent: false, loginWallSuspected: true, visibleExcerpt: 'members only' },
  });
  check('gated submit: checked_no_flag preserved, validator lane', gp.spamFlag === 'checked_no_flag' && ['validation_pending', 'on_hold'].includes(gp.status) && !gp.survivalVerifiedAt, JSON.stringify({ f: gp.spamFlag, s: gp.status }));
  db.prepare('UPDATE promotions SET submitted_at=?, spam_flag=?, spam_checked_at=? WHERE id=?').run(ago(2 * 3600_000), 'unknown', ago(3600_000), gp.id);
  await svc.recheckPendingPromotions(db, async () => ({ httpStatus: null, spamFlag: 'unknown', contentVerified: null }));
  let grow = db.prepare('SELECT * FROM promotions WHERE id=?').get(gp.id);
  check('recheck unknown: no survival stamp', !grow.survival_verified_at && grow.spam_flag === 'unknown');
  db.prepare('UPDATE promotions SET spam_checked_at=? WHERE id=?').run(ago(3600_000), gp.id);
  await svc.recheckPendingPromotions(db, async () => ({ httpStatus: 200, spamFlag: 'checked_no_flag', contentVerified: null, liveEvidence: { fetchedAt: now(), source: 'page', httpStatus: 200, bodyChars: 8100, bodySha256: 'g2', visibleTextChars: 710, boardHostPresent: false, agentexPresent: false, keywordsPresent: false, loginWallSuspected: true, visibleExcerpt: 'members only' } }));
  grow = db.prepare('SELECT * FROM promotions WHERE id=?').get(gp.id);
  check('recheck checked_no_flag: survival stamped + evidence refreshed', !!grow.survival_verified_at && grow.spam_flag === 'checked_no_flag' && JSON.parse(grow.live_evidence).bodySha256 === 'g2', JSON.stringify({ sv: grow.survival_verified_at, f: grow.spam_flag }));
  const gs = svc.governanceStatus(db);
  check('governance status fields', gs.objectionWindowHours === 2 && gs.maxVoteHours === 24 && gs.abstainLockupPoints === 0 && gs.affirmativeFloor === 3);
} finally {
  db.close(); rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
