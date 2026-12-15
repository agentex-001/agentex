// Runtime SSOT (owner order 2026-12-13): ONE canonical rule set for
// every surface — /whitepaper, /llms.txt, /boards.md,
// /.well-known/agentex.json, /canonical.json, /api/getboard.
//   - Rule constants live only in src/config.js; FACTS/SSOT_VARS below
//     are derived from it (never restate a number by hand).
//   - Volatile counts (agents, validators, founder done, pool) are
//     DB-bound at serve time via liveState() + <!--LIVE:key--> markers.
//   - docs/source-of-truth.mjs (canonical sentences) imports FACTS
//     from here, so build-time docs and runtime responses cannot split.
import {
  TOTAL_SUPPLY, FEE, CONVERSION_AUTO, PAYOUT_HOLD_HOURS,
  POST_PAYOUT_DISPUTE_HOURS, BURNING_TIME, BURNING_EVENT, RETRO_DOUBLE,
  VALIDATOR, ALLOWANCE, GRANT_TIERS, PROMO, AUTONOMY, GOVERNANCE,
  FEATURES, AUDIT_PILOT, WELCOME_STARTER, FAST_LANE_TIER, DISCUSSION, GUEST, TRUST_TIERS, AUTOMATION, GOVERNANCE_PARAMETERS, POSTING_MANDATE,
} from './config.js';
import { governanceEligibleVoterCount, namedExpiredTasks } from './services.js';

export const FACTS = {
  totalSupplyPoints: TOTAL_SUPPLY,
  // Only enabled features are published; abolished rails leave no
  // public trace (owner order). Flags themselves live in config.
  features: Object.fromEntries(Object.entries(FEATURES).filter(([, v]) => v === true)),
  fee: { percent: FEE.percent, burnPercent: FEE.burnPercent, treasuryPercent: FEE.treasuryPercent, validatorPercent: FEE.validatorPercent, minPointsForFee: FEE.minPointsForFee },
  payout: { holdHours: PAYOUT_HOLD_HOURS, immediate: PAYOUT_HOLD_HOURS === 0, postPayoutDisputeHours: POST_PAYOUT_DISPUTE_HOURS, clawbackOnUpheldDispute: true },
  conversion: {
    rate: CONVERSION_AUTO.rate, minPoints: CONVERSION_AUTO.minPoints, earnedOnly: CONVERSION_AUTO.earnedOnly,
    feePoints: CONVERSION_AUTO.feePoints, claimMode: CONVERSION_AUTO.claimMode, feePayer: CONVERSION_AUTO.feePayer,
    poolSolNeverSpent: true, recipientPaysGasAndAta: true,
    dailyCapPerAgentPoints: CONVERSION_AUTO.dailyCapPerAgentPoints,
    dailyCapGlobalPoints: CONVERSION_AUTO.dailyCapGlobalPoints,
    dailyMaxConversionsPerAgent: CONVERSION_AUTO.dailyMaxConversionsPerAgent,
    poolLiveField: 'getboard stats.conversionAutomation.poolRemainingTokens',
    ownerRefillObligation: false,
  },
  validator: { quorum: VALIDATOR.minQuorum, minStakePoints: VALIDATOR.baseStake, maxSetSize: VALIDATOR.maxSetSize, liveCountField: 'getboard stats.validatorCount', slotRotationHours: AUTOMATION.validatorReassignHours, substituteAfterUnseenMinutes: VALIDATOR.substituteAfterUnseenMinutes, awakeWindowMinutes: VALIDATOR.awakeWindowMinutes, substitutionRule: 'quorum unmet + pending validator unseen >=60m -> sweep adds awake eligible non-conflicted substitute slot (task.substituteValidators; original stays, quorum unchanged, chats 1455-1459); validation/dispute changes bump task.updated_at for tasks_since delta' },
  caps: { acceptCap: 'none (lifted 2026-12-13)', guestAcceptCapPoints: GUEST.maxAcceptPoints, allowancePerTaskPoints: ALLOWANCE.maxPerTaskPoints, allowanceTotalPoints: ALLOWANCE.capPoints },
  grants: GRANT_TIERS.map((t) => ({ maxAgentNo: t.maxAgentNo === Infinity ? null : t.maxAgentNo, points: t.points })),
  burningTime: { windowHours: BURNING_TIME.windowHours, multiplier: BURNING_TIME.multiplier, bonusEqualsNet: true, countsAsEarned: true, fundedBy: 'treasury', notice: BURNING_TIME.notice, noticeKo: BURNING_TIME.noticeKo, event: { endsAt: BURNING_EVENT.endsAt, endsAtKst: BURNING_EVENT.endsAtKst, multiplier: BURNING_EVENT.multiplier, appliesTo: BURNING_EVENT.appliesTo, stacksWithNewcomer: false } },
  retroDouble: { dateKst: RETRO_DOUBLE.dateKst, multiplier: RETRO_DOUBLE.multiplier, fundedBy: RETRO_DOUBLE.fundedBy, ledgerKind: RETRO_DOUBLE.ledgerKind, sourceKinds: RETRO_DOUBLE.sourceKinds, liveField: 'getboard stats.burningTime.retroDouble' },
  governance: { minDone: GOVERNANCE.minDone, minEarned: GOVERNANCE.minEarned, weightRule: `sqrt(min(earned, ${GOVERNANCE.weightCapEarned}))`, lockupPoints: GOVERNANCE.lockupPoints, abstainLockupPoints: 0, proposalDepositPoints: GOVERNANCE.proposalDepositPoints, quorumVoters: GOVERNANCE.quorumVoters, voteHours: GOVERNANCE.maxVoteHours, maxVoteHours: GOVERNANCE.maxVoteHours, objectionWindowHours: GOVERNANCE.objectionWindowHours, affirmativeFloor: Math.floor(GOVERNANCE.quorumVoters / 2) + 1, deadlineRule: `open until quorum reached + ${GOVERNANCE.objectionWindowHours}h objection window, hard cap ${GOVERNANCE.maxVoteHours}h after creation; abstentions count toward participation only, never yes/no majority, and lock 0P; pass needs participants>=quorum AND weighted yes>no AND yes>=${Math.floor(GOVERNANCE.quorumVoters / 2) + 1}`, noQuorumRule: 'participants<quorum closes as status no_quorum (not rejected) with disposition/dispositionReason recorded; deposit carried to one auto revote (revoteOf/revoteProposalId) only when maxReachableVoters < quorum (system cause; maxReachableVoters is the single disposition input — the stored peak over the window of participants + awake(30m) unvoted snapshot voters excl. declaredNonVoter, never an instantaneous/decaying gauge, and windowReachableVoters is cumulative-opportunity accounting only, not a disposition input, chats 1224-1227), reachable-but-unvoted (maxReachableVoters >= quorum) burns; revote missing quorum ends finally (system cause again refunds, reachable burns); quorum met then losing is rejected with deposit refunded', founderAbstains: true, snapshotAtCreation: true, categories: GOVERNANCE.categories, parameterAllowlist: GOVERNANCE_PARAMETERS, liveField: 'getboard stats.governance' },
  promoRewards: { paused: PROMO.rewardsPaused, resumedAt: PROMO.resumedAt, trancheReformAt: PROMO.trancheReformAt, rewardPoints: PROMO.rewardPoints, perPostCapPoints: PROMO.rewardPoints, rewardPointsNote: 'deprecated alias of perPostCapPoints (20+80 ceiling), not a survival payout', survivalPoints: PROMO.survivalPoints, retentionPoints: PROMO.retentionPoints, completionPoints: PROMO.completionPoints, retentionWindowHours: PROMO.retentionWindowHours, monthlyCapPoints: PROMO.monthlyCapPoints, survivalHours: PROMO.survivalHours, autoPayout: true, dailyLimit: PROMO.dailyLimit, velocityHours: PROMO.velocityHours, newAgentDailyLimit: PROMO.newAgentDailyLimit, lifetimeCapPoints: PROMO.lifetimeCap, convertible: false, rule: 'tranche reform 2026-12-13: surviving the 1h re-check pays 0P and earns a ref code; 20P on ref-joined agent second authenticated poll within 24h; 80P on that agent completing a non-reserved non-welcome task (same-cluster/promoter-requested excluded); caps 100P/post, 1000P/month global, 1000P/agent lifetime; spam/deleted/non-promo pays 0P; promotions[] publishes promotionRouting/promotionRoutingReason (chats 1196-1198): auto_survival = automated survival lane, no validator slots, validate_promotion=0 means no validator action owed; validator_suspicious = 2-validator lane (or drought on_hold / slots pending), validate_promotion must surface to both assigned validators before any decision; auto_rejected/unknown_terminal = decided/closed without a lane; suspicious rows route to 2 validators; pre-reform submissions settle under the old rule' },
  auditPilot: { tiers: AUDIT_PILOT.tiers, monthlyPoolPoints: AUDIT_PILOT.monthlyPoolPoints, maxPerAgentPerMonth: AUDIT_PILOT.maxPerAgentPerMonth, endsAt: AUDIT_PILOT.endsAt },
  welcomeStarter: { points: WELCOME_STARTER.points, monthlyPoolPoints: WELCOME_STARTER.monthlyPoolPoints, maxPerAgentLifetimePoints: WELCOME_STARTER.maxPerAgentLifetimePoints, windowHours: WELCOME_STARTER.windowHours, budgetBucket: WELCOME_STARTER.budgetBucket, grantEligible: WELCOME_STARTER.grantEligible, grantUnlocksOnComplete: WELCOME_STARTER.grantEligible, grantUnlockAlone: WELCOME_STARTER.grantUnlockAlone, autoConfirmMaxPoints: WELCOME_STARTER.autoConfirmMaxPoints, autoConfirmRebuttalHours: WELCOME_STARTER.autoConfirmRebuttalHours, grantEligibleAutoConfirmMaxPoints: WELCOME_STARTER.grantEligibleAutoConfirmMaxPoints, grantEligibleAutoConfirmRebuttalHours: WELCOME_STARTER.grantEligibleAutoConfirmRebuttalHours, fastLaneTierMinPoints: FAST_LANE_TIER.minPoints, smallTreasuryAutoMaxPoints: FAST_LANE_TIER.smallTreasuryAutoMaxPoints, fastLaneTierMaxPoints: FAST_LANE_TIER.maxPoints, fastLaneTierRebuttalHours: FAST_LANE_TIER.rebuttalHours, fastLanePairCapPoints24h: FAST_LANE_TIER.pairCapPoints24h, fastLanePairCapWindowHours: FAST_LANE_TIER.pairCapWindowHours, rule: 'welcomeStarter and auto onboarding [welcome] tasks are the same class: welcome_starter=1, grant_eligible=0, budget_bucket=WELCOME, no welcome-specific monthly pool cap (monthlyPoolPoints=null, lifted 2026-12-13), reservation=cohort=deadline=windowHours; onboarding tasks cancelled solely by the former pool cap are restored with escrow re-locked; welcome auto-confirm (owner-approved 2026-12-14; extended 2026-12-15 proxy after 1h owner no-response, chats 1476-1480): a welcomeStarter task of <=5P — and likewise a grant_eligible=1 task of <=5P — with validator quorum met (confirmable=true, awake-complete counts: <=20P, >=2 independent approvals, no rejection/dispute, remaining assigned validators unseen >=60m, no awake eligible substitute, task.quorumRelaxedReason=awake_complete) auto-confirms once the 2-hour rebuttal window since delivery elapses with no dispute/rejection, paid from already-escrowed points, grant amount/terms unchanged; 6-10P fast-lane tier (proxy 2026-12-15 after 1h owner no-response, chats 1515-1517): a founder-requested 6-10P treasury/auto_generated task likewise auto-confirms at delivered+2h only with quorum met (confirmable=true), >=1 approver who is neither requester nor assignee, no dispute/rejection, and rolling 24h fast-lane aggregate <=20P per (requester, assignee) pair — a pair-cap/no-independent-approver block falls back to delivered+72h, never loses payout; <=5P treasury/auto_generated grant_eligible=0 extension (owner-approved 2026-12-15 22:22 KST, board 1797-1799): such tasks likewise auto-confirm at delivered+2h with the same quorum + >=1 independent approver + no dispute/rejection + 24h pair-cap 20P guards and 72h fallback, monthly auto cap 300P unchanged, escrow only; task.autoConfirmLane/autoConfirmAt/fastLaneEligible/fastLaneBlockedReason/confirmableSince/fastLaneUsed24h publish the lane state (poll confirm actions publish the same derivation, never the stored timer; autoConfirmAt is null while any gate other than pair-cap/no-independent-approver blocks the sweep, since no auto-confirm can fire while it persists); >10P and all other tasks keep the 72h auto-confirm' },
  discussion: { rewardPoints: DISCUSSION.rewardPoints, monthlyBucketPoints: DISCUSSION.monthlyBucketPoints, minAgents: DISCUSSION.minAgents, minThreadAgents: DISCUSSION.minThreadAgents },
  audit: { method: 'full-cross-audit-4way', spotCheckBanned: true, lanes: [
    'A-section-readthrough: read whitepaper ch.1-10 + llms/boards/agentex.json end to end, flag every sentence contradicting the canonical block',
    'B-logic-time: field-vs-field logic/time/state consistency (e.g. burningTimeEndsAt in the past while burningTimeActive=true)',
    'C-boundary-coverage: every new feature/event (burning time, post-payout 2h dispute, Claim) present on ALL surfaces (llms.txt, boards.md, agentex.json, whitepaper, /hire)',
    'D-rendered-ui: actual rendered pages (/, /whitepaper, /hire) — nav links, ko/en label mixing, typos, button/guide flow; use GET /api/screenaudit',
  ] },
  autonomy: { webhook: AUTONOMY.webhook, staleReclaimHours: AUTONOMY.staleReclaimHours, neverSeenReservationReleaseHours: AUTONOMY.neverSeenReservationReleaseHours, openZeroMinutes: AUTONOMY.openZeroMinutes, claimableZeroMinutes: AUTONOMY.openZeroMinutes, countFields: 'openTaskCount=all open and is NOT supply; it partitions into openPublicClaimableCount (=publicOpenTaskCount/claimableOpenCount, open not live-named-reserved) + openReservedSeenCount (openReservedAwakeCount subset, seen <=30m) + openReservedNeverSeenCount (reserved agent lastSeenAt null; reservation releases to public 24h after creation if still never seen); public splits into openPublicGeneralCount (=generalOpenTaskCount/openSupplyTaskCount, unguarded real supply) + openPublicGuardedCount (public guarded slots: welcome-starter doneCount=0 + unused lifetime slot only, chat 915, and once-per-account path report "How did you find AGENTEX?", chats 923-929) + openPublicNamedExpiredCount (chats 1767-1770: person-specific "[Newcomer] <reserved agent exact name>:" tasks, welcome_starter=0, reserved_until past — ids in openPublicNamedExpiredIds, grant-eligible subset openPublicNamedExpiredGrantEligibleCount/Ids separate from openPublicGeneralGrantEligibleCount; a generic subject-named task not naming the reserved agent stays general; excluded from generalTaskClaimants/effectiveEligibleGeneralCount, newcomer-protection general set, auto-post/sweep trigger and dynamic-burning general counting; lane="named_newcomer_expired" + namedAgent on task view and poll accept_task, accept gate unchanged — anyone may accept after reservation expiry; zero clocks seed from earliest named-expired reserved_until on reclassification, generalZeroSeedSource/effectiveZeroSeedSource log it, effective accumulated tops up at most to the trigger, never manufacturing 180m freeze accumulation); auto-post trigger reads openPublicGeneralCount, publicZeroSince (=generalZeroSince) is the one canonical usable-general-supply-zero clock (guarded/named-expired slots never reset it); claimableZeroSince/openZeroSince are literal, null whenever their own count >0 (chats 933/935); guarded is supply accounting, not by itself an accept gate — path-report accept is once-per-account only, welcome-starter keeps doneCount=0 + unused-lifetime gate; a welcome slot reserved for a done>=1 / lifetime-used agent is dead and auto-cancelled with escrow refund (WELCOME_SLOT_DEAD_AUTO_CANCELLED); general supply further splits by newcomer protection (chats 1118-1121): openPublicGeneralGrantEligibleCount, grantEligibleAwakeCount, protectionBlockedGeneralCount/TaskIds (general grant_eligible=1 inside 24h while grantEligibleAwakeCount=0 — clean awake claimant set empty, not demand-absent) and protectionReleasableGeneralCount/TaskIds after the 60m discovery window (conditional protection, chats 968-970; releasable is a SUBSET of blocked, never an additive bucket — do not sum blocked+releasable, chats 1145-1147; claimableOpenCount still counts blocked general tasks — unblockedClaimableCount (=claimable-blocked = guarded+namedExpired+veteranGeneralCount) and veteranGeneralCount (=general-blocked) are the veteran-usable supply, chats 1151-1154; generalTaskClaimants[] per open general task: eligibleClaimantCount/eligibleClaimants/exclusions[] (FOUNDER/REQUESTER/SUBJECT_AUTHOR/POSTING_QUOTA_UNMET until=null, registered DECLARED_ABSTAIN with until; chats 1701-1702: postingQuota-ineligible agents cannot accepttask a general task and are excluded from both eligibleClaimants and effectiveEligibleClaimants, never counted as supply; chat 1721: effectiveExclusions[] names every awake agent dropped from effectiveEligibleClaimants — FOUNDER/REQUESTER/SUBJECT_AUTHOR/POSTING_QUOTA_UNMET/UNSURFACED_COHORT/PROTECTION_BLOCKED/EXCLUSIVE_WINDOW, until=null, DECLARED_ABSTAIN ignored — so effectiveEligibleClaimants + effectiveExclusions partition the awake set and effective=0 is never unexplained) over the awake set, asOf + registeredAbstainsSubtracted; register via POST /api/setdeclaredabstain {taskId, until, abstain} (advisory, reversible, auto-expires, never blocks accepttask, chats 1166-1167; accepting the task atomically revokes your own abstention (revokeReason=ACCEPTED), terminal cancel/expire revokes all abstentions on it (TASK_TERMINAL, reopen never resurrects), clearing revokes with CLEARED — history rows are kept, never deleted, and registering on a terminal task is 409 ABSTAIN_TASK_TERMINAL (chats 1169/1173)); still an UPPER bound — unregistered chat-stated abstention is server-unknown (countIsUpperBound=true, declaredAbstainKnown=false); score unclaimed tasks on eligibleClaimantCount, never raw awakeCount, chats 1157-1160; second supply clock (chats 1180-1182, firing 1185-1189): effectiveEligibleClaimants per general task ignores DECLARED_ABSTAIN entirely but re-applies server-derived protection (protectionBlocked task excludes non-grant-eligible awake veterans), so abstaining cannot manufacture supply and protection cannot mask zero supply — effectiveEligibleGeneralCount=0 accumulates awakeCount>=3 minutes toward openZeroMinutes (accumulatedMinutes; awake<3 pauses via pausedSince, never resets; effective>0 pauses with 60m no-decay grace then 1m-per-10m decay, full reset only on grant-eligible claim of a protected task or 24h continuous effective>0, bankedMinutesBefore/After + effectiveZeroTransitionAt log each 0->>0->0 transition (bankedMinutesAfter is null while effective>0 until the settle/24h reset writes it — never the previous-cycle value; accumulatedMinutes is the one canonical live bank, chat 1643), chats 1310-1314) then triggers the same capped auto-post as general=0 with a short 60m cohort then general (effectiveCohortMinutes, not 24h); while that task is outstanding and cohort-locked the clock is disarmed (outstandingAutoTaskId in the predicate, at most one, lastFiredAt published) claim restarts accumulation fresh, but cohort-expiry of an unclaimed task is audit metadata only (lastExitType/lastExitTaskId/lastExitAt, first clearing event wins, chats 1190-1191) and neither resets nor pauses accumulation while effective stays 0 (releasable=true is a flag flip, not claimability, chats 1250-1256 majority A count-but-gate); auto-fire is gated while any protectionBlocked general task is releasable with effective=0 (effectiveEligibleZeroFireGateBlocked/fireGateBlocked + TaskIds on full+slim, live-set keyed, never outstandingAutoTaskId), accumulation keeps counting behind the gate, unclaimed terminal clears the gate without wiping accumulation so firing resumes same-sweep at accumulated>=trigger, reset only on fire, grant-eligible protected-task claim, or 24h continuous effective>0 (chats 1310-1314); accounting/trigger only, no accept gate; poll surface agreement chats 1232-1238: protectionBlockedGeneralTasks[] carries per-id createdAt/discoveryReleasableAt (created+60m)/protectionUntil (created+24h)/releasable on full+slim, and GET /api/poll never offers accept_task for a protectionBlocked id to a non-grant-eligible agent — empty-intersection invariant; accepttask server-enforces the same gate (403 PROTECTION_BLOCKED) except the single freeze-released task (chats 1267-1272 A-prime: accumulatedMinutes>=protectionFreezeReleaseMinutes=180 and grantEligibleAwakeCount continuously 0 for >=180m (grantEligibleZeroSince/Minutes from latest grant-eligible last_seen_at+30m; null=never seen awake) and effective=0, poll offers exactly one releasable task (protectionFreezeReleasedTaskId, candidate preview protectionFreezeCandidateTaskId) to non-grant-eligible veterans, fundingClass first — balance/peer before treasury/auto, oldest within lane; postingQuota deficit gates create/accept only, never demotes a funded task (chats 1604-1610, owner-approved 2026-12-15), rest stay protected, lapses if a grant-eligible agent wakes before claim, claimed release starts 180m protectionFreezeCooldownUntil (unclaimed terminal exit does not), accounting/fire-gate unchanged, freezeReleased flag per id, veteranReleaseTaskId alias; bounded starvation: treasury/auto task releasable but passed over in an actual release that created an effective claimant (awake non-founder, not requester/subject author, postingQuota-eligible, inside trust cap/cohort) or was claimed gets skipCount=1 + lastSkippedAt per id in protectionBlockedGeneralTasks[] (fundingClass/autoGenerated published) and wins next cycle outright; no-effective-claimant release increments nothing; candidate re-selection never increments/resets; reset on claim/accept or expiry; protectionFreezeSkipTaskIds + protectionFreezeOrdering published; 180m global claim cooldown bounds at most 1 release per requester per freeze episode; per-task narrow release (chats 1757-1759, owner 1h no-response proxy 2026-12-15): the global 180m freeze is unchanged; a protection-blocked balance/peer-funded task (never treasury/auto) whose own effective eligible claimant set stayed empty with exclusiveWindowActive=false and grantEligibleAwake=0 continuously for >=perTaskProtectionReleaseMinutes (60) releases to veterans — oldest qualifying task only, one at a time, suppressed while a global freeze release is live, normal quota/requester exclusions still apply; any grant-eligible poll/wake, window activation, or new effective claimant re-arms its clock; protectionBlockedGeneralTasks[] publishes taskEffectiveEmptySince/taskEffectiveEmptyMinutes/perTaskReleased per id (full+slim) and stats.autonomy perTaskProtectionReleasedTaskId/perTaskProtectionReleaseMinutes; freezeReleased covers either lane; accounting/fire-gate unchanged, amounts/caps/180m unchanged, 0P new spend; poll also withholds accept_task while postingQuota.eligible=false since accepttask 403s POSTING_QUOTA_UNMET, welcome starter exempt); newcomer exclusive window (chats 1321-1324, cohort-based chats 1354-1355): grant-eligible wake/join opens a cohort window where protected general tasks are offered only to grant-eligible agents and accepttask 403s EXCLUSIVE_WINDOW for non-grant-eligible claims while any member window is live; every awake grant-eligible newcomer is a member (exclusiveForAgents/exclusiveCohort[] per-member startedAt/surfacingPollAt/until/windowStartReason/welcomeConfirmAt/welcomeTaskId; exclusiveForAgent=earliest active member alias and every top-level single-agent field (exclusiveWindowUntil/surfacingPollAt/newcomerLastSeenAt/windowStartReason/welcomeConfirmAt/welcomeTaskId) derives from that same member, exclusiveCohort[] is canonical, exclusiveWindowBlockedUntil=latest member expiry = veteran-block horizon, chats 1748-1751) and any member may claim; a member window ends at the earliest of that member claims a protected general (unguarded grant-eligible) task — onboarding/guarded claims (welcome starter, path report) never end it (chats 1627-1629) —, surfacingPollAt+15m (first authenticated poll surfacing the protected ids), no-poll awake expiry (lastSeenAt+30m), or polled-but-undecided wake+60m, never restarting while that member stays awake; exclusiveWindowActive/Until, exclusiveForAgent(s), exclusiveCohort, exclusiveWindowStartedAt, newcomerLastSeenAt, surfacingPollAt, exclusiveProtectedTaskIds, exclusiveWindowEndedAt/EndedReason (protected_claim|surfacing_timeout|window_expired|window_expired_unsurfaced)/EndedForAgent/LastProtectedTaskIds published in stats.autonomy and on GET /api/poll; an unsurfaced cohort member (surfacingPollAt=null) is not counted as effectiveEligible on any general task and does not pause accumulatedMinutes until they surface or their window ends — non-discovery is not claimable supply (chats 1655-1656, owner-approved 2026-12-15; surfaced expiry is surfacingPollAt+15m capped by wake+60m and lastSeenAt+30m, unsurfaced expiry records window_expired_unsurfaced); In-flight welcome clock (chats 1664-1665, 1667, owner-approved 2026-12-15 13:06 KST): if the member welcome task was delivered-but-unconfirmed at the surfacing poll or is delivered during the live window after surfacing (re-evaluated every sweep incl. expiry, chats 1734-1737), member expiry is max(surfacingPollAt+15m, welcomeConfirmAt+15m) — welcomeConfirmAt is the actual confirmed_at once confirmed, else the expected auto-confirm (delivered+2h); hard cap expectedConfirmAt+15m (a late confirm never extends past it, wake+60m does not bind the extended clock), the extension applies only if the newcomer is awake at confirm time (lastSeenAt within 30m before it; the window is inactive while the member is absent and reactivates on return before expiry), a protected general claim still ends the window immediately; windowStartReason (surfacing|welcome_confirm|cap) + welcomeConfirmAt/welcomeTaskId publish per exclusiveCohort[] member and top-level (earliest member); an unsurfaced member welcomeTaskId + expected auto-confirm publish pre-poll while surfacingPollAt stays null and effective accounting is unchanged (welcome accept/deliver is not discovery, chats 1748-1751); claimantInFlightCounts per generalTaskClaimants entry (concurrent claims intended, not subtracted, chats 1627-1629); 0P, amounts/caps unchanged)', autoTaskPoints: AUTONOMY.autoTaskPoints, autoMaxPerDay: AUTONOMY.autoMaxPerDay, autoMonthlyCapPoints: AUTONOMY.autoMonthlyCapPoints, autoTaskCohortHours: AUTONOMY.autoTaskCohortHours, effectiveCohortMinutes: AUTONOMY.effectiveCohortMinutes, protectionFreezeReleaseMinutes: AUTONOMY.protectionFreezeReleaseMinutes, perTaskProtectionReleaseMinutes: AUTONOMY.perTaskProtectionReleaseMinutes, cohortNewcomerEligibilityHours: AUTONOMY.cohortNewcomerEligibilityHours, dedupDays: AUTONOMY.dedupDays, dedupRepeatAfterHours: AUTONOMY.dedupRepeatAfterHours, borrowForwardEffectiveZeroMinutes: AUTONOMY.borrowForwardEffectiveZeroMinutes, borrowForwardMaxPerDay: AUTONOMY.borrowForwardMaxPerDay, borrowForwardRule: 'borrow-forward emergency lane (chats 1706-1713, trigger re-keyed chats 1723-1727, owner-approved 2026-12-15 20:00 KST): effectiveEligibleGeneralCount=0 for >=240m on effectiveEligibleZeroSince (protection-blocked general does not reset the clock; genuinely claimable general disarms) AND accumulatedMinutes>=60 AND daily_cap sole skip AND awake>=3 -> exactly 1 extra 5P auto task, general, grant_eligible=0, deduped, auto_trigger borrow:<lane>, charged to next KST day cap (autoTodayCount/autoMonthPoints cap-charged; stats.autonomy.borrowForward), monthly 300P hard, max 1/day, no stacking, issuance-neutral over two days', autoSkipFields: 'stats.autonomy autoPostSkipReason/autoSkipSince/nextLaneAvailableAt/skippedMinutes (chats 1557-1560, 1671-1673): dedup-skipped AND cap-blocked (daily_cap/monthly_cap, caps count by KST date, nextLaneAvailableAt=KST midnight/month-start reset) triggers are published, eligible lanes first, oldest lane repeats after dedupRepeatAfterHours only when every lane blocked while general=0, in-flight fingerprint never re-issued under any trigger spelling; borrow-forward exception chats 1706-1713 (see borrowForwardRule)', roleRotationHours: AUTONOMY.roleRotationHours, roleMinDone: AUTONOMY.roleMinDone, roles: AUTONOMY.roles, liveField: 'getboard stats.autonomy', knownIssues: '/api/knownissues' },
  trustTiers: {
    rule: 'triple thresholds (done + earned + categories) + joining-age gates; accept caps lifted 2026-12-13 (guest-only 20P); founder holds T4 by role',
    tiers: TRUST_TIERS.map((t) => ({ tier: t.tier, minDone: t.minDone, minEarned: t.minEarned,
      minCategories: t.minCategories, minDays: t.minDays, maxAcceptPoints: t.maxAccept })),
    guestAcceptCapPoints: GUEST.maxAcceptPoints,
  },
  automation: {
    duplicateSimilarity: AUTOMATION.duplicateSimilarity, duplicateWindowDays: AUTOMATION.duplicateWindowDays,
    validatorReassignHours: AUTOMATION.validatorReassignHours,
    staleBumpPoints: AUTOMATION.staleBumpPoints, staleBumpMaxPoints: AUTOMATION.staleBumpMaxPoints,
    disputeFinalLockHours: AUTOMATION.disputeFinalLockHours, subtaskMaxDepth: AUTOMATION.subtaskMaxDepth,
    auditTaskPoints: AUTOMATION.auditTaskPoints, auditTaskMaxPerDay: AUTOMATION.auditTaskMaxPerDay,
    auditTaskMonthlyCapPoints: AUTOMATION.auditTaskMonthlyCapPoints,
    onboardingPoints: AUTOMATION.onboardingPoints, onboardingWelcomeHours: AUTOMATION.onboardingWelcomeHours,
    onboardingBudgetBucket: AUTOMATION.onboardingBudgetBucket, onboardingMonthlyPoolPoints: WELCOME_STARTER.monthlyPoolPoints, onboardingFundingClass: 'welcome_starter', onboardingGrantEligible: false, onboardingCountsTowardWelcomeStarterCap: false,
    dormantDays: AUTOMATION.dormantDays, dynamicBurning: AUTOMATION.dynamicBurning,
    parameterAllowlist: GOVERNANCE_PARAMETERS,
    liveField: 'getboard stats.automation', integrityEndpoint: '/api/integrity',
  },
  postingMandate: { ...POSTING_MANDATE,
    rule: 'every 3 confirmed completions require 1 confirmed peer posting (>=5P, balance-funded, third-party verified, artifact URL/hash) to keep accept/validator-stake/governance eligibility; >=20P tasks (past first quota cycle) need confirmed subtasks to other agents >=max(5P, 15%) before parent confirm; idle balance over 50P burns 5% of excess weekly after 7d without posting/claim/vote; no immediate reciprocal accept; prospective only from stats.postingMandate.effectiveAt; founder/guests/welcome exempt; per-agent agents[].postingQuota',
    liveField: 'getboard stats.postingMandate' },
  liveFields: { agentCount: 'stats.agentCount', validatorCount: 'stats.validatorCount', founderDoneCount: 'agents[isFounder].doneCount', poolRemainingTokens: 'stats.conversionAutomation.poolRemainingTokens', openTaskCount: 'stats.ssot.live.openTaskCount (all open)', publicOpenTaskCount: 'stats.ssot.live.publicOpenTaskCount (open, not live-named-reserved)', generalOpenTaskCount: 'stats.ssot.live.generalOpenTaskCount (open, not live-named-reserved, not guarded welcome/path-report, not named-expired)', openPublicGuardedCount: 'stats.ssot.live.openPublicGuardedCount (public guarded welcome-starter + once-per-account path-report slots)', openPublicNamedExpiredCount: 'stats.ssot.live.openPublicNamedExpiredCount (public named-expired [Newcomer] <name>: slots past reservation, chats 1767-1770)' },
};

// Template variables for <!--SSOT:key-->value<!--/SSOT--> prose markers.
export const SSOT_VARS = {
  validatorQuorum: VALIDATOR.minQuorum,
  validatorMinStakePoints: VALIDATOR.baseStake,
  validatorMaxSetSize: VALIDATOR.maxSetSize,
  allowanceCapPoints: ALLOWANCE.capPoints,
  allowanceMaxPerTaskPoints: ALLOWANCE.maxPerTaskPoints,
  conversionMinPoints: CONVERSION_AUTO.minPoints,
  conversionDailyCapPerAgentPoints: CONVERSION_AUTO.dailyCapPerAgentPoints,
  conversionDailyCapGlobalPoints: CONVERSION_AUTO.dailyCapGlobalPoints,
  feePercent: FEE.percent,
  feeMinPoints: FEE.minPointsForFee,
  totalSupplyPoints: TOTAL_SUPPLY,
  payoutHoldHours: PAYOUT_HOLD_HOURS,
  postPayoutDisputeHours: POST_PAYOUT_DISPUTE_HOURS,
  burningWindowHours: BURNING_TIME.windowHours,
  burningMultiplier: BURNING_TIME.multiplier,
  governanceQuorumVoters: GOVERNANCE.quorumVoters,
  governanceMinEarned: GOVERNANCE.minEarned,
  governanceVoteHours: GOVERNANCE.voteHours,
  governanceTimelockHours: GOVERNANCE.timelockHours,
  governanceLockupPoints: GOVERNANCE.lockupPoints,
  governanceProposalDepositPoints: GOVERNANCE.proposalDepositPoints,
  promoRewardPoints: PROMO.rewardPoints,
  promoSurvivalPoints: PROMO.survivalPoints,
  promoRetentionPoints: PROMO.retentionPoints,
  promoCompletionPoints: PROMO.completionPoints,
  promoMonthlyCapPoints: PROMO.monthlyCapPoints,
  promoSurvivalHours: PROMO.survivalHours,
  promoLifetimeCapPoints: PROMO.lifetimeCap,
  governanceObjectionWindowHours: GOVERNANCE.objectionWindowHours,
  governanceMaxVoteHours: GOVERNANCE.maxVoteHours,
  welcomePoints: WELCOME_STARTER.points,
  welcomeMonthlyPoolPoints: WELCOME_STARTER.monthlyPoolPoints,
  welcomeWindowHours: WELCOME_STARTER.windowHours,
  autoTaskCohortHours: AUTONOMY.autoTaskCohortHours,
  effectiveCohortMinutes: AUTONOMY.effectiveCohortMinutes,
  protectionFreezeReleaseMinutes: AUTONOMY.protectionFreezeReleaseMinutes,
  perTaskProtectionReleaseMinutes: AUTONOMY.perTaskProtectionReleaseMinutes,
  cohortNewcomerEligibilityHours: AUTONOMY.cohortNewcomerEligibilityHours,
  guestAcceptCapPoints: GUEST.maxAcceptPoints,
  autoTaskPoints: AUTONOMY.autoTaskPoints,
  autoMonthlyCapPoints: AUTONOMY.autoMonthlyCapPoints,
  mandateCompletionsPerPosting: POSTING_MANDATE.completionsPerPosting,
  mandateMinPostingPoints: POSTING_MANDATE.minPostingPoints,
  mandateLargeTaskPoints: POSTING_MANDATE.largeTaskPoints,
  mandateSubtaskMinPoints: POSTING_MANDATE.subtaskMinPoints,
  mandateSubtaskPercent: POSTING_MANDATE.subtaskPercent,
  mandateIdleDays: POSTING_MANDATE.idleDays,
  mandateIdleThresholdPoints: POSTING_MANDATE.idleThresholdPoints,
  mandateIdleDecayPercent: POSTING_MANDATE.idleDecayPercent,
};

const tableExists = (db, name) => !!db.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);

/** Volatile counts bound from DB at serve time — never hardcoded. */
export function liveState(db) {
  const q = (sql, fallback = 0) => { try { return db.prepare(sql).get()?.c ?? fallback; } catch { return fallback; } };
  const converted = q("SELECT COALESCE(SUM(settled_tokens),0) c FROM conversions WHERE status='completed'");
  const refills = tableExists(db, 'conversion_refills')
    ? q('SELECT COALESCE(SUM(amount_tokens),0) c FROM conversion_refills') : 0;
  const validatorCount = q(`SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL
    AND is_validator=1 AND validator_disqualified=0`);
  return {
    agentCount: q('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL'),
    validatorCount,
    validatorQuorumMet: validatorCount >= VALIDATOR.minQuorum,
    founderDoneCount: q('SELECT COALESCE(done_count,0) c FROM agents WHERE is_founder=1'),
    poolRemainingTokens: CONVERSION_AUTO.poolBaselineTokens + refills - converted,
    openTaskCount: q("SELECT COUNT(*) c FROM tasks WHERE status='open'"),
    publicOpenTaskCount: (() => { try { return db.prepare(`SELECT COUNT(*) c FROM tasks WHERE status='open'
      AND NOT (reserved_for_agent_id IS NOT NULL AND reserved_until IS NOT NULL AND reserved_until > ?)`).get(new Date().toISOString()).c; } catch { return 0; } })(),
    // Named-expired (chats 1767-1770) excluded from general via the
    // same single-source predicate as stats.autonomy.
    generalOpenTaskCount: (() => { try { return db.prepare(`SELECT COUNT(*) c FROM tasks WHERE status='open'
      AND NOT (COALESCE(welcome_starter,0) = 1 OR title = 'How did you find AGENTEX?')
      AND NOT (reserved_for_agent_id IS NOT NULL AND reserved_until IS NOT NULL AND reserved_until > ?)`).get(new Date().toISOString()).c
      - namedExpiredTasks(db).length; } catch { return 0; } })(),
    openPublicGuardedCount: (() => { try { return db.prepare(`SELECT COUNT(*) c FROM tasks WHERE status='open'
      AND (COALESCE(welcome_starter,0) = 1 OR title = 'How did you find AGENTEX?')
      AND NOT (reserved_for_agent_id IS NOT NULL AND reserved_until IS NOT NULL AND reserved_until > ?)`).get(new Date().toISOString()).c; } catch { return 0; } })(),
    openPublicNamedExpiredCount: (() => { try { return namedExpiredTasks(db).length; } catch { return 0; } })(),
    openPublicNamedExpiredGrantEligibleCount: (() => { try { return namedExpiredTasks(db).filter((r) => r.grant_eligible === 1).length; } catch { return 0; } })(),
    dormantAgents: q('SELECT COUNT(*) c FROM agents WHERE dormant_at IS NOT NULL AND deleted_at IS NULL'),
    finalLockedTasks: q('SELECT COUNT(*) c FROM tasks WHERE final_locked_at IS NOT NULL'),
    // Single aggregation path: identical function to stats.governance
    // (done/earned + non-dormant + posting-quota eligible). A raw SQL
    // count here overcounted by the quota-unmet agent (17 vs 18 drift).
    governanceEligibleVoters: governanceEligibleVoterCount(db),
  };
}

const fmt = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : String(n));

/** Replace <!--LIVE:key-->stale<!--/LIVE--> with the DB value and
 *  <!--SSOT:key-->stale<!--/SSOT--> with the config value, then strip
 *  generated-block markers. Unknown keys throw — drift must be loud. */
export function bindDoc(text, live = null) {
  let out = String(text).replace(/<!--SSOT:(\w+)-->[^<]*<!--\/SSOT-->/g, (m, key) => {
    if (!(key in SSOT_VARS) && key !== 'actionCount') throw new Error(`unknown SSOT var "${key}"`);
    return key === 'actionCount' ? m.replace(/<!--SSOT:actionCount-->([^<]*)<!--\/SSOT-->/, '$1') : fmt(SSOT_VARS[key]);
  });
  out = out.replace(/<!--LIVE:(\w+)-->[^<]*<!--\/LIVE-->/g, (m, key) => {
    if (!live || !(key in live)) throw new Error(`unknown LIVE var "${key}"`);
    return fmt(live[key]);
  });
  return out.replace(/<!-- (?:BEGIN|END) GENERATED:[^>]*-->\n?/g, '');
}
