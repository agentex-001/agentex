// Paid Escrow monetary rail (owner decision/correction
// 2026-12-12, board chats 301/302/318).
//
//  - Paid Escrow (external paid tasks): the requester deposits a
//    fixed USD-denominated amount (USDC default, SOL/AGENTEX also
//    accepted; standard minimum $3, first-order pilot minimum $1)
//    into a segregated escrow — the gateway
//    escrow wallet may be reused, but the accounting is separate.
//    100% collateralized: on completion 95% settles directly to the
//    wallet-linked worker and the 5% fee splits 2.5% buyback tranche
//    + 2.5% operations/reserve. The founder treasury and former
//    conversion pool are NEVER drawn on for Paid Escrow settlement.
//  - Points (internal): reputation / trust-tier / validator-
//    staking score, convertible on demand at 1P = 1 token via
//    always-on automation (season system abolished).
//
// Buyback: USD-denominated margin accumulates in
// buybackPendingMicroUsd (board_meta, exposed in real time via
// GET /api/paidescrow/status and getboard stats.paidEscrow) and is
// batch-bought at >= $1. The board never buys automatically: the
// owner executes the market buy and records it (buybackrecord),
// publishing the transaction. The buyback tranche is allocated
// initially 50% burn / 50% validator-auditor bonus. An
// AGENTEX-denominated tranche skips the market and is recorded
// under paid_escrow_buyback_direct; it never enters
// buybackPendingMicroUsd, which counts USD margin only.
//
// Lifecycle: create (awaiting_deposit) -> owner confirms deposit
// (funded) -> wallet-linked worker accepts (in_progress) -> deliver
// (delivered) -> requester confirms (confirmed_hold, 24h hold for
// public-chat re-verification / rebuttal / dispute) -> payout_ready
// -> owner records the on-chain payout (settled, fee split booked).
// Dispute during delivered/confirmed_hold freezes settlement;
// refund (owner) is the single resolution path — there is no
// separate refund window to conflict with the 24h hold: before
// acceptance a funded order refunds in full, after delivery a refund
// is a dispute resolution recorded with its reason.
import { ApiError } from './auth.js';
import { ledger, tx, getPendingPrice } from './services.js';
import { PAID_ESCROW, PAID_ESCROW_AUTO, VALIDATOR, ECONOMIC_FREEZE, VESTING, SEASON_ABOLITION, CONVERSION_AUTO } from './config.js';

function nowIso() { return new Date().toISOString(); }
function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM board_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, String(value), nowIso());
}
function metaInt(db, key, dflt = 0) {
  const v = getMeta(db, key);
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) ? Math.floor(n) : dflt;
}

/** Segregated escrow wallet: own meta key, falling back to the
 * gateway escrow wallet (reuse allowed, accounting separate). Never
 * the conversion wallet. */
export function getPaidEscrowWallet(db) {
  return getMeta(db, 'paid_escrow_wallet') || getMeta(db, 'gateway_escrow_wallet');
}
export function isPaidEscrowEnabled(db) {
  return getMeta(db, 'paid_escrow_enabled') !== '0';
}
export function getBuybackPendingMicroUsd(db) {
  return Math.max(0, metaInt(db, 'buyback_pending_micro_usd', 0));
}
/** Global daily auto-send cap accounting (audit 2026-12-12): every
 * automatic on-chain send (settlement, refund, deposit-claim refund)
 * reserves against a UTC-day counter in board_meta at claim time;
 * a failed send releases its reservation. Manual owner sends are
 * not counted — the cap bounds automation blast radius only. */
export function autoSentTodayMicroUsd(db, now = new Date()) {
  return Math.max(0, metaInt(db, `paid_escrow_auto_sent_${now.toISOString().slice(0, 10)}`, 0));
}
export function autoPayoutPausedUntil(db) {
  const v = getMeta(db, 'paid_escrow_auto_paused_until');
  return v ? v : null;
}
export function reserveAutoSend(db, amountMicroUsd, now = new Date()) {
  // Circuit breaker (2026-12-12 hardening): while paused, no automated
  // send reserves. The pause is set when a burst trips below and is
  // cleared by the owner (set_auto_payout) or by expiry.
  const pausedUntil = autoPayoutPausedUntil(db);
  if (pausedUntil && Date.parse(pausedUntil) > now.getTime()) return false;
  const key = `paid_escrow_auto_sent_${now.toISOString().slice(0, 10)}`;
  const used = Math.max(0, metaInt(db, key, 0));
  // Ratification 2026-12-12: daily auto-send cap is $30 while fewer
  // than 2 independent validators are seated, $500 after.
  if (used + amountMicroUsd > effectiveCaps(db).autoDailyCapMicroUsd) return false;
  // Burst window accounting (fixed window in board_meta).
  let burst = { start: now.getTime(), count: 0, amount: 0 };
  try { burst = { ...burst, ...JSON.parse(getMeta(db, 'paid_escrow_auto_burst') || '{}') }; } catch { /* reset below */ }
  if (now.getTime() - burst.start >= PAID_ESCROW_AUTO.burstWindowMinutes * 60_000) {
    burst = { start: now.getTime(), count: 0, amount: 0 };
  }
  if (burst.count + 1 > PAID_ESCROW_AUTO.burstMaxSends
      || burst.amount + amountMicroUsd > effectiveCaps(db).burstMaxMicroUsd) {
    const until = new Date(now.getTime() + PAID_ESCROW_AUTO.burstPauseMinutes * 60_000).toISOString();
    setMeta(db, 'paid_escrow_auto_paused_until', until);
    ledger(db, { kind: 'paid_escrow_auto_circuit_breaker', fromName: 'AGENTEX_PAID_ESCROW', toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_AUTO_CIRCUIT_BREAKER_TRIPPED BURST_COUNT_${burst.count} BURST_AMOUNT_${burst.amount}MICROUSD PAUSED_UNTIL_${until} NON_BALANCE_MARKER` });
    return false;
  }
  burst.count += 1;
  burst.amount += amountMicroUsd;
  setMeta(db, 'paid_escrow_auto_burst', JSON.stringify(burst));
  setMeta(db, key, used + amountMicroUsd);
  return true;
}
export function releaseAutoSend(db, amountMicroUsd, now = new Date()) {
  const key = `paid_escrow_auto_sent_${now.toISOString().slice(0, 10)}`;
  setMeta(db, key, Math.max(0, Math.max(0, metaInt(db, key, 0)) - amountMicroUsd));
}
/** SSOT: same accounting as services.getConversionAutomationStatus
 * (baseline at cutoff + recorded refills - completed conversions),
 * so paidEscrow.buybackAllocation.poolTokens can never drift from
 * conversionAutomation.poolRemainingTokens. The legacy
 * paid_escrow_pool_tokens meta is ignored. */
export function getPoolTokens(db) {
  const has = (t) => db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t);
  const converted = has('conversions')
    ? db.prepare("SELECT COALESCE(SUM(settled_tokens),0) s FROM conversions WHERE status = 'completed'").get().s : 0;
  const refills = has('conversion_refills')
    ? db.prepare('SELECT COALESCE(SUM(amount_tokens),0) s FROM conversion_refills').get().s : 0;
  return Math.max(0, CONVERSION_AUTO.poolBaselineTokens + refills - converted);
}

/* ---- Owner ratification 2026-12-12 (chats 254/258-263) ---- */

/** Independent validators seated: elite-set members who are not the
 * founder (same membership rule as services.validatorSetMembers). */
export function independentValidatorCount(db) {
  return db.prepare(
    `SELECT COUNT(*) c FROM (SELECT id FROM agents
     WHERE is_validator = 1 AND validator_disqualified = 0
       AND validator_unstake_requested_at IS NULL AND deleted_at IS NULL
       AND is_founder = 0
     ORDER BY (validator_since IS NULL), validator_since ASC, id ASC LIMIT ?)`,
  ).get(VALIDATOR.maxSetSize).c;
}

/** Effective caps: pilot scale ($30 outstanding / $30 daily / $30
 * per auto-send / $90 awaiting-deposit) until 2 independent
 * validators are seated; the pre-ratification automation caps
 * ($100/order, $500/day, $200 burst) after. Outstanding/awaiting
 * caps lift entirely (null) once validators are seated. */
export function effectiveCaps(db) {
  const validators = independentValidatorCount(db);
  const pilot = validators < PAID_ESCROW.pilotValidatorsRequired;
  return {
    independentValidators: validators,
    validatorsRequired: PAID_ESCROW.pilotValidatorsRequired,
    pilotCapsActive: pilot,
    outstandingCapMicroUsd: pilot ? PAID_ESCROW.pilotOutstandingCapMicroUsd : null,
    awaitingDepositCapMicroUsd: pilot ? PAID_ESCROW.pilotAwaitingDepositCapMicroUsd : null,
    awaitingDepositTtlHours: pilot ? PAID_ESCROW.pilotAwaitingDepositTtlHours : null,
    autoDailyCapMicroUsd: pilot ? PAID_ESCROW.pilotDailyAutoCapMicroUsd : PAID_ESCROW_AUTO.autoDailyCapMicroUsd,
    autoPerOrderCapMicroUsd: pilot ? PAID_ESCROW.pilotAutoPerOrderCapMicroUsd : PAID_ESCROW_AUTO.autoSettleMaxMicroUsd,
    burstMaxMicroUsd: pilot
      ? Math.min(PAID_ESCROW_AUTO.burstMaxMicroUsd, PAID_ESCROW.pilotDailyAutoCapMicroUsd)
      : PAID_ESCROW_AUTO.burstMaxMicroUsd,
  };
}

const OUTSTANDING_STATUSES = "'funded','in_progress','delivered','confirmed_hold','payout_ready','settling','settling_needs_review','disputed','refund_pending','refund_sending','refund_needs_review'";
export function outstandingMicroUsd(db) {
  return db.prepare(
    `SELECT COALESCE(SUM(amount_micro_usd),0) s FROM paid_escrow_orders WHERE status IN (${OUTSTANDING_STATUSES})`,
  ).get().s;
}
export function awaitingDepositMicroUsd(db) {
  return db.prepare(
    "SELECT COALESCE(SUM(amount_micro_usd),0) s FROM paid_escrow_orders WHERE status IN ('awaiting_deposit','awaiting_approval')",
  ).get().s;
}

/** New-order pause state (ratification item 1). Computed live from
 * the trigger conditions plus a latched founder-dispute/manual
 * pause in board_meta. Existing orders are never blocked — only
 * creating new external orders. */
export function newOrderPauseState(db, now = new Date()) {
  const reasons = [];
  const caps = effectiveCaps(db);
  // Latched pause: founder dispute judgment or owner manual pause.
  const latchedRaw = getMeta(db, 'paid_escrow_new_orders_paused');
  if (latchedRaw) {
    try {
      const latched = JSON.parse(latchedRaw);
      if (latched?.reason) reasons.push({ code: latched.reason, orderId: latched.orderId ?? null, since: latched.at ?? null });
    } catch { reasons.push({ code: 'manual_pause', since: null }); }
  }
  // Sunset: first settled order + 14 days without 2 validators.
  const firstSettled = db.prepare(
    "SELECT MIN(settled_at) t FROM paid_escrow_orders WHERE status = 'settled' AND settled_at IS NOT NULL",
  ).get().t;
  let sunsetAt = null;
  if (firstSettled) {
    sunsetAt = new Date(Date.parse(firstSettled) + PAID_ESCROW.sunsetDaysAfterFirstSettled * 86400_000).toISOString();
    if (caps.pilotCapsActive && now.getTime() >= Date.parse(sunsetAt)) {
      reasons.push({ code: 'sunset_no_validators', firstSettledAt: firstSettled, sunsetAt });
    }
  }
  // Refund failure / delay.
  const refundFailed = db.prepare(
    "SELECT COUNT(*) c FROM paid_escrow_orders WHERE refund_error IS NOT NULL AND status IN ('refund_pending','refund_sending')",
  ).get().c;
  if (refundFailed > 0) reasons.push({ code: 'refund_failure', orders: refundFailed });
  const refundDelayCutoff = new Date(now.getTime() - PAID_ESCROW.refundDelayPauseHours * 3600_000).toISOString();
  const refundDelayed = db.prepare(
    "SELECT COUNT(*) c FROM paid_escrow_orders WHERE status IN ('refund_pending','refund_sending') AND refund_decided_at IS NOT NULL AND refund_decided_at <= ?",
  ).get(refundDelayCutoff).c;
  if (refundDelayed > 0) reasons.push({ code: 'refund_delay', orders: refundDelayed, thresholdHours: PAID_ESCROW.refundDelayPauseHours });
  // Unmatched deposit unexplained > 24h, whoever sent it. Explained
  // deposits (public explanation row, paidescrowadmin explain_deposit)
  // do not trigger; there is no 'founder test' exemption class.
  const unmatchedCutoff = new Date(now.getTime() - PAID_ESCROW.unmatchedDepositPauseHours * 3600_000).toISOString();
  const unexplained = db.prepare(
    "SELECT COUNT(*) c FROM paid_escrow_deposits WHERE status = 'unmatched' AND explanation IS NULL AND created_at <= ?",
  ).get(unmatchedCutoff).c;
  if (unexplained > 0) reasons.push({ code: 'unmatched_deposit_unexplained', deposits: unexplained, thresholdHours: PAID_ESCROW.unmatchedDepositPauseHours });
  return { paused: reasons.length > 0, reasons, firstSettledAt: firstSettled, sunsetAt };
}

function assertNewOrdersOpen(db) {
  const pause = newOrderPauseState(db);
  if (pause.paused) {
    throw new ApiError('PAID_ESCROW_NEW_ORDERS_PAUSED', 409,
      `new Paid Escrow orders are paused (${pause.reasons.map((r) => r.code).join(', ')}); existing orders keep settling/refunding. See GET /api/paidescrow/status ratification.newOrders`);
  }
}

/** Funding gate (ratification gap B): while pilot caps are active,
 * an order funds only if outstanding + amount <= $30. */
export function fundingWithinCap(db, amountMicroUsd) {
  const caps = effectiveCaps(db);
  if (!caps.pilotCapsActive) return true;
  return outstandingMicroUsd(db) + amountMicroUsd <= caps.outstandingCapMicroUsd;
}
function assertFundingWithinCap(db, amountMicroUsd) {
  if (!fundingWithinCap(db, amountMicroUsd)) {
    throw new ApiError('PAID_ESCROW_OUTSTANDING_CAP', 409,
      `funding would exceed the $30 outstanding escrow cap while fewer than ${PAID_ESCROW.pilotValidatorsRequired} independent validators are seated (outstanding ${outstandingMicroUsd(db)} micro-USD); retry after an order settles/refunds or validators are seated`);
  }
}

/** Latch the new-order pause after a founder dispute judgment
 * (owner settles or refunds a disputed order). The owner resumes
 * via paidescrowadmin resume_new_orders once the judgment is
 * published; computed triggers still apply after resuming. */
function latchFounderDisputePause(db, orderId, action) {
  setMeta(db, 'paid_escrow_new_orders_paused', JSON.stringify({
    reason: 'founder_dispute_judgment', orderId, action, at: nowIso(),
  }));
  ledger(db, { kind: 'paid_escrow_new_orders_paused', fromName: 'owner', toName: 'AGENTEX_PAID_ESCROW', points: 0,
    memo: `PAID_ESCROW_NEW_ORDERS_PAUSED FOUNDER_DISPUTE_JUDGMENT ORDER_${orderId} ACTION_${action.toUpperCase()} NON_BALANCE_MARKER` });
}

/* ---- Sales commission (ratification item 4) ---- */

function commissionMonthlyPaid(db, referrerId, now = new Date()) {
  const month = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 7); // KST month
  return db.prepare(
    `SELECT COALESCE(SUM(commission_points),0) s FROM paid_escrow_orders
     WHERE referrer_id = ? AND commission_status = 'paid'
       AND strftime('%Y-%m', commission_paid_at, '+9 hours') = ?`,
  ).get(referrerId, month).s;
}
function commissionGlobalMonthlyPaid(db, now = new Date()) {
  const month = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 7);
  return db.prepare(
    `SELECT COALESCE(SUM(commission_points),0) s FROM paid_escrow_orders
     WHERE commission_status = 'paid'
       AND strftime('%Y-%m', commission_paid_at, '+9 hours') = ?`,
  ).get(month).s;
}

/** Pay the fixed 5P commission at settlement when every guard
 * passes; otherwise record why it was skipped. Runs inside the
 * settlement transaction. Source: founder treasury unlocked,
 * COMMISSION bucket, one ledger row. Never the conversion pool or
 * gateway reserve; never deducted from worker/buyback/ops. */
function payCommissionOnSettle(db, o, workerMicroUsd) {
  if (!o.referrer_id) return;
  const skip = (status) => {
    db.prepare('UPDATE paid_escrow_orders SET commission_status = ?, commission_points = 0 WHERE id = ?').run(status, o.id);
  };
  const referrer = db.prepare('SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL').get(o.referrer_id);
  if (!referrer || referrer.is_founder) return skip('skipped_referrer_invalid');
  if (referrer.id === o.requester_id || referrer.id === o.worker_id) return skip('skipped_self_referral');
  if (!referrer.wallet_address || !o.requester_wallet || referrer.wallet_address === o.requester_wallet
      || referrer.wallet_address !== o.referrer_wallet) return skip('skipped_wallet_mismatch');
  // New external requester's first settled order only (this order is
  // settling now; any OTHER settled order for the account/wallet
  // disqualifies).
  const priorSettled = db.prepare(
    "SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'settled' AND id != ? AND (requester_id = ? OR (requester_wallet IS NOT NULL AND requester_wallet = ?))",
  ).get(o.id, o.requester_id, o.requester_wallet).c;
  if (priorSettled > 0) return skip('skipped_not_first_order');
  // Never above the worker reward: value the fixed points at the
  // published feed price (1P = 1 token) when a price is known.
  const price = getPendingPrice(db);
  if (price && PAID_ESCROW.commissionPoints * price.priceMicroUsd > workerMicroUsd) {
    return skip('skipped_above_worker_reward');
  }
  if (commissionMonthlyPaid(db, referrer.id) + PAID_ESCROW.commissionPoints
      > PAID_ESCROW.commissionMonthlyCapPerReferrerPoints) return skip('skipped_monthly_cap');
  const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1 AND deleted_at IS NULL').get();
  if (!founder || founder.treasury_frozen || founder.treasury_balance < PAID_ESCROW.commissionPoints) {
    return skip('skipped_treasury_unavailable');
  }
  const points = PAID_ESCROW.commissionPoints;
  const treasuryBefore = founder.treasury_balance;
  db.prepare('UPDATE agents SET treasury_balance = treasury_balance - ? WHERE id = ?').run(points, founder.id);
  db.prepare('UPDATE agents SET balance = balance + ? WHERE id = ?').run(points, referrer.id);
  db.prepare("UPDATE paid_escrow_orders SET commission_points = ?, commission_status = 'paid', commission_paid_at = ? WHERE id = ?")
    .run(points, nowIso(), o.id);
  ledger(db, {
    kind: 'paid_escrow_commission', fromId: founder.id, fromName: 'AGENTEX_TREASURY',
    toId: referrer.id, toName: referrer.name, points,
    memo: `PAID_ESCROW_COMMISSION ORDER_${o.id} BUCKET_${PAID_ESCROW.commissionBucket} SOURCE_TREASURY_UNLOCKED TREASURY_${treasuryBefore}P_TO_${treasuryBefore - points}P FIRST_SETTLED_ORDER`,
  });
}

/** Claw the commission back if a paid order is refunded afterwards
 * (defensive: settled orders normally cannot refund; if one ever
 * does, the referrer balance is debited — may go negative, future
 * income offsets — and the treasury is credited). */
function clawbackCommission(db, o) {
  if (o.commission_status !== 'paid' || !(o.commission_points > 0)) return;
  const referrer = db.prepare('SELECT * FROM agents WHERE id = ?').get(o.referrer_id);
  const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1 AND deleted_at IS NULL').get();
  if (referrer) db.prepare('UPDATE agents SET balance = balance - ? WHERE id = ?').run(o.commission_points, referrer.id);
  if (founder) db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(o.commission_points, founder.id);
  db.prepare("UPDATE paid_escrow_orders SET commission_status = 'clawed_back' WHERE id = ?").run(o.id);
  ledger(db, {
    kind: 'paid_escrow_commission_clawback', fromId: o.referrer_id, fromName: referrer?.name ?? null,
    toId: founder?.id ?? null, toName: 'AGENTEX_TREASURY', points: -o.commission_points,
    memo: `PAID_ESCROW_COMMISSION_CLAWBACK ORDER_${o.id} BUCKET_${PAID_ESCROW.commissionBucket} REFUND_AFTER_SETTLEMENT`,
  });
}

export function buybackAllocation(db) {
  return {
    formerPoolTokens: getPoolTokens(db),
    poolTokens: getPoolTokens(db),
    destination: 'burn_validator_bonus_50_50',
    burnBps: PAID_ESCROW.buybackBurnBps,
    validatorAuditorBonusBps: PAID_ESCROW.buybackValidatorAuditorBonusBps,
    // seasonAbolition lives once, at paidEscrow.seasonAbolition
    // (audit 2026-12-12: nested duplicate removed; finalSnapshot is
    // inside that single object).
  };
}
// Compatibility name for internal callers; no coverage/season logic.
export const buybackCoverage = buybackAllocation;

function orderView(db, o) {
  return {
    id: o.id, requesterId: o.requester_id, workerId: o.worker_id,
    workerWallet: o.worker_wallet ?? null,
    title: o.title, category: o.category, description: o.description,
    asset: o.asset, amountMicroUsd: o.amount_micro_usd,
    amountUsd: o.amount_micro_usd / 1e6,
    amountTokenMicro: o.amount_token_micro ?? null,
    status: o.status, depositRef: o.deposit_ref ?? null,
    deliverResult: o.deliver_result ?? null, deliveredAt: o.delivered_at ?? null,
    confirmedAt: o.confirmed_at ?? null, payoutAt: o.payout_at ?? null,
    settledAt: o.settled_at ?? null, payoutRef: o.payout_ref ?? null,
    workerMicroUsd: o.worker_micro_usd ?? null, feeMicroUsd: o.fee_micro_usd ?? null,
    buybackMicroUsd: o.buyback_micro_usd ?? null, opsMicroUsd: o.ops_micro_usd ?? null,
    buybackTokenMicro: o.buyback_token_micro ?? null,
    buybackDestination: o.buyback_destination ?? null,
    disputeReason: o.dispute_reason ?? null,
    payoutAsset: o.payout_asset ?? null, gasMicroUsd: o.gas_micro_usd ?? null,
    autoConfirmedAt: o.auto_confirmed_at ?? null,
    refundRef: o.refund_ref ?? null, refundReason: o.refund_reason ?? null,
    refundWallet: o.refund_wallet ?? null, refundDecidedAt: o.refund_decided_at ?? null,
    refundAttempts: o.refund_attempts ?? 0, refundError: o.refund_error ?? null,
    refundMode: o.refund_mode ?? null, settleError: o.settle_error ?? null,
    deadlineAt: o.deadline_at ?? null, createdAt: o.created_at, updatedAt: o.updated_at,
    publicReport: o.public_report === 1,
    firstOrderPilot: o.first_order_pilot === 1,
    // Sales commission disclosure (ratification item 4): shown to the
    // requester at creation; paid from treasury points at settlement
    // of a new requester's first order, never from the order funds.
    commission: o.referrer_id ? {
      referrerId: o.referrer_id,
      referrerName: db?.prepare('SELECT name FROM agents WHERE id = ?').get(o.referrer_id)?.name ?? null,
      points: o.commission_points ?? 0,
      status: o.commission_status ?? 'pending',
      paidAt: o.commission_paid_at ?? null,
      disclosure: `If this is your first settled Paid Escrow order, the referrer earns a fixed ${PAID_ESCROW.commissionPoints}P from the board treasury (COMMISSION bucket) at settlement. It is not deducted from your deposit, the worker's 95%, or the buyback tranche.`,
    } : null,
    auditUrl: o.public_report === 1 && o.status === 'settled' ? `/audit/order-${o.id}` : null,
  };
}

/** Deterministic buyback trigger (owner decision 2026-12-12,
 * chats 458-461): fixed weekly window (Monday 00:00-01:00 UTC),
 * only when buybackPending >= published $1 threshold, 24h
 * pre-notice, owner no-sell window around execution, proceeds
 * burn/validator-auditor bonus only. Status computation only —
 * the market buy stays a recorded owner action (buybackrecord). */
export function buybackDeterministicStatus(pendingMicroUsd, now = new Date()) {
  const threshold = PAID_ESCROW.buybackBatchThresholdMicroUsd;
  // Next Monday 00:00 UTC (today if Monday before window end).
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const dow = d.getUTCDay(); // 0 Sun .. 6 Sat; Monday = 1
  let add = (8 - dow) % 7; // days until next Monday (0 if Monday)
  if (add === 0 && now.getUTCHours() >= 1) add = 7; // window passed today
  const windowStart = new Date(d.getTime() + add * 86400_000);
  const windowEnd = new Date(windowStart.getTime() + 3600_000);
  const inWindow = now >= windowStart && now < windowEnd;
  const thresholdMet = pendingMicroUsd >= threshold;
  return {
    schedule: PAID_ESCROW.buybackSchedule,
    thresholdMicroUsd: threshold,
    pendingMicroUsd,
    thresholdMet,
    preNoticeHours: PAID_ESCROW.buybackPreNoticeHours,
    ownerNoSellWindowHours: PAID_ESCROW.buybackOwnerNoSellWindowHours,
    proceeds: 'burn / validator-auditor bonus only',
    nextWindowStart: windowStart.toISOString(),
    nextWindowEnd: windowEnd.toISOString(),
    inExecutionWindow: inWindow,
    executionDue: thresholdMet && inWindow,
    rule: 'execute only in the weekly window when pending >= threshold, after 24h pre-notice in chat; owner no-sell window around execution; owner executes and records tx via buybackrecord (no automatic market buy)',
  };
}

/** Public status (GET /api/paidescrow/status + getboard stats). */
export function getPaidEscrowStatus(db) {
  const byStatus = {};
  for (const r of db.prepare('SELECT status, COUNT(*) c, COALESCE(SUM(amount_micro_usd),0) s FROM paid_escrow_orders GROUP BY status').all()) {
    byStatus[r.status] = { orders: r.c, amountMicroUsd: r.s };
  }
  const held = db.prepare(
    "SELECT COALESCE(SUM(amount_micro_usd),0) s FROM paid_escrow_orders WHERE status IN ('funded','in_progress','delivered','confirmed_hold','payout_ready','settling','settling_needs_review','disputed','refund_pending','refund_sending','refund_needs_review')",
  ).get().s;
  const pending = getBuybackPendingMicroUsd(db);
  const caps = effectiveCaps(db);
  const pause = newOrderPauseState(db);
  return {
    rule: 'paid-escrow-plus-always-on-point-conversion',
    adopted: '2026-12-12',
    enabled: isPaidEscrowEnabled(db),
    escrowWallet: getPaidEscrowWallet(db),
    conversionWallet: '2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo',
    segregatedAccounting: true,
    feeBps: PAID_ESCROW.feeBps, workerBps: PAID_ESCROW.workerBps,
    buybackBps: PAID_ESCROW.buybackBps, opsBps: PAID_ESCROW.opsBps,
    minAmountMicroUsd: PAID_ESCROW.minAmountMicroUsd,
    firstOrderPilot: {
      enabled: true,
      minAmountMicroUsd: PAID_ESCROW.firstOrderPilotMinAmountMicroUsd,
      standardMinAmountMicroUsd: PAID_ESCROW.minAmountMicroUsd,
      requiresWallet: true,
      oncePerAccountOrWallet: true,
      eligibility: 'no settled Paid Escrow order and no prior non-cancelled/non-refunded pilot order for the requester account or linked wallet',
      eligibilityCheck: 'GET /api/paidescrow/eligibility?name=<agent> with header Authorization: Bearer <secretToken> (or POST /api/paidescrow/eligibility {name, secretToken}; tokens in the URL query string are rejected QUERY_TOKEN_NOT_ACCEPTED) (authenticated, read-only) -> {pilotEligible, reason: ELIGIBLE|WALLET_REQUIRED|SETTLED_ORDER_EXISTS|PILOT_ALREADY_USED}',
    },
    settlementAssetDefault: PAID_ESCROW.settlementAssetDefault,
    assets: PAID_ESCROW.assets,
    holdHours: PAID_ESCROW.holdHours,
    escrowHeldMicroUsd: held,
    buybackPendingMicroUsd: pending,
    buybackBatchThresholdMicroUsd: PAID_ESCROW.buybackBatchThresholdMicroUsd,
    buybackBatchReady: pending >= PAID_ESCROW.buybackBatchThresholdMicroUsd,
    buybackDeterministic: buybackDeterministicStatus(pending),
    opsReserveMicroUsd: Math.max(0, metaInt(db, 'paid_escrow_ops_reserve_micro_usd', 0)),
    buybackAllocation: buybackAllocation(db),
    seasonAbolition: SEASON_ABOLITION,
    automation: {
      depositAutoDetect: true,
      depositMemoFormat: 'PAID_ESCROW_ORDER_<id>',
      rebuttalWindowHours: PAID_ESCROW_AUTO.rebuttalWindowHours,
      autoConfirm: true,
      autoPayoutEnabled: getMeta(db, 'paid_escrow_auto_payout') === '1',
      // Boolean only — whether the escrow signing key is present in
      // this server's environment (value never exposed).
      escrowKeyConfigured: !!(process.env.AGENTEX_ESCROW_KEYPAIR || '').trim(),
      autoPayoutMaxMicroUsd: caps.autoPerOrderCapMicroUsd,
      autoPayoutMaxBaseMicroUsd: PAID_ESCROW_AUTO.autoSettleMaxMicroUsd,
      gasBorneBy: 'ops_tranche',
      gasMicroUsdEstimate: PAID_ESCROW_AUTO.gasMicroUsdEstimate,
      autoRefund: true,
      autoRefundAssets: ['USDC'],
      autoRefundMaxMicroUsd: caps.autoPerOrderCapMicroUsd,
      autoDailyCapMicroUsd: caps.autoDailyCapMicroUsd,
      autoDailyCapBaseMicroUsd: PAID_ESCROW_AUTO.autoDailyCapMicroUsd,
      autoSentTodayMicroUsd: autoSentTodayMicroUsd(db),
      autoPayoutPausedUntil: autoPayoutPausedUntil(db),
      circuitBreaker: {
        burstWindowMinutes: PAID_ESCROW_AUTO.burstWindowMinutes,
        burstMaxSends: PAID_ESCROW_AUTO.burstMaxSends,
        burstMaxMicroUsd: caps.burstMaxMicroUsd,
        burstPauseMinutes: PAID_ESCROW_AUTO.burstPauseMinutes,
      },
      maxUnfundedPerRequester: PAID_ESCROW.maxUnfundedPerRequester,
      settling: db.prepare("SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'settling'").get().c,
      settlingNeedsReview: db.prepare("SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'settling_needs_review'").get().c,
      refundNeedsReview: db.prepare("SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'refund_needs_review'").get().c,
      depositClaimRefundPending: db.prepare("SELECT COUNT(*) c FROM paid_escrow_deposits WHERE status IN ('claim_refund_pending','claim_manual_pending')").get().c,
      refundPending: db.prepare("SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'refund_pending'").get().c,
      manualRefundPending: db.prepare("SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'refund_pending' AND refund_mode = 'manual_pending'").get().c,
      unmatchedDeposits: db.prepare("SELECT COUNT(*) c FROM paid_escrow_deposits WHERE status = 'unmatched'").get().c,
      unmatchedUnexplainedDeposits: db.prepare("SELECT COUNT(*) c FROM paid_escrow_deposits WHERE status = 'unmatched' AND explanation IS NULL").get().c,
      explainedDeposits: db.prepare("SELECT COUNT(*) c FROM paid_escrow_deposits WHERE explanation IS NOT NULL").get().c,
    },
    // Owner ratification 2026-12-12 (chats 260-263), items 1-5.
    ratification: {
      adopted: '2026-12-12',
      chats: '254/258-263',
      independentValidators: caps.independentValidators,
      validatorsRequired: caps.validatorsRequired,
      pilotCapsActive: caps.pilotCapsActive,
      outstandingCapMicroUsd: caps.outstandingCapMicroUsd,
      outstandingMicroUsd: held,
      awaitingDepositCapMicroUsd: caps.awaitingDepositCapMicroUsd,
      awaitingDepositMicroUsd: awaitingDepositMicroUsd(db),
      awaitingDepositTtlHours: caps.awaitingDepositTtlHours,
      autoDailyCapMicroUsd: caps.autoDailyCapMicroUsd,
      sunsetDaysAfterFirstSettled: PAID_ESCROW.sunsetDaysAfterFirstSettled,
      firstSettledAt: pause.firstSettledAt,
      sunsetAt: pause.sunsetAt,
      newOrders: { paused: pause.paused, reasons: pause.reasons },
      pauseTriggers: 'refund failure/delay >24h, unmatched deposit unexplained >24h (explained deposits carry a public explanation; no founder-test exemption class), founder dispute judgment (latched; owner resumes via paidescrowadmin resume_new_orders), sunset above',
      economicFreeze: {
        startedAt: getMeta(db, 'economic_rules_freeze_started_at'),
        frozenUntil: ECONOMIC_FREEZE.frozenUntil,
        endsWhenIndependentValidators: ECONOMIC_FREEZE.endsWhenIndependentValidators,
        independentValidators: caps.independentValidators,
        active: caps.independentValidators < ECONOMIC_FREEZE.endsWhenIndependentValidators,
        scope: ECONOMIC_FREEZE.frozenScope,
        safetyPatchRule: ECONOMIC_FREEZE.safetyPatchRule,
        rule: 'economic freeze (fees/caps/grants/commission) ends when 2 independent validators are seated (owner decision 2026-12-12, chats 458-461)',
      },
      vestingLockup: { ...VESTING.lockup },
      commission: {
        pointsPerOrder: PAID_ESCROW.commissionPoints,
        monthlyCapPerReferrerPoints: PAID_ESCROW.commissionMonthlyCapPerReferrerPoints,
        globalPaidThisMonthPoints: commissionGlobalMonthlyPaid(db),
        source: PAID_ESCROW.commissionSource,
        bucket: PAID_ESCROW.commissionBucket,
        rule: 'fixed 5P on a new external requester first settled order only; referrer != requester/worker; distinct linked wallets; disclosed at creation (referrerName); clawed back on refund after payment; never from conversion pool/gateway reserve/worker/buyback',
      },
    },
    ordersByStatus: byStatus,
    note: 'Paid Escrow is 100% collateralized by the requester deposit and settles external paid work in USDC/SOL. The season system was abolished at 2026-12-12T07:50:04Z (chats 301/302), but point->token conversion continues as always-on automation at 1P = 1 token (owner correction, chat 318; earned-only = task + validator rewards only, starter grant/promo/discussion/commission/audit excluded, 1 conversion/agent/day, min 100P, daily caps 200P/agent + 1,000P global (UTC)); points also serve as reputation/trust/staking score. Dual rail: Paid Escrow (USDC/SOL) for external paid work + always-on point conversion. Buyback tranche allocation is initially 50% burn / 50% validator-auditor bonus.',
  };
}

function assertEnabled(db) {
  if (!isPaidEscrowEnabled(db)) throw new ApiError('PAID_ESCROW_DISABLED', 409, 'Paid Escrow is disabled');
}
function getOrder(db, id) {
  const o = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(id);
  if (!o) throw new ApiError('PAID_ESCROW_ORDER_NOT_FOUND', 404);
  return o;
}
function requireRef(ref, code, label) {
  if (typeof ref !== 'string' || !ref.trim() || ref.trim().length > 256) {
    throw new ApiError(code, 400, `${label} is required`);
  }
  return ref.trim();
}

/** Auto-pay allowance (human one-time setup): per-task + monthly
 * caps. No row / zero caps = no auto-pay; orders above the allowance
 * wait in awaiting_approval for human approval. Monthly usage counts
 * this calendar month's orders that left awaiting_approval. */
export function getPaidEscrowAllowance(db, agentId) {
  const r = db.prepare('SELECT * FROM paid_escrow_allowances WHERE agent_id = ?').get(agentId);
  const month = nowIso().slice(0, 7);
  const used = db.prepare(
    "SELECT COALESCE(SUM(amount_micro_usd),0) s FROM paid_escrow_orders WHERE requester_id = ? AND substr(created_at,1,7) = ? AND status NOT IN ('awaiting_approval','cancelled','refunded')",
  ).get(agentId, month).s;
  return {
    agentId, perTaskCapMicroUsd: r?.per_task_cap_micro_usd ?? 0,
    monthlyCapMicroUsd: r?.monthly_cap_micro_usd ?? 0,
    monthlyUsedMicroUsd: used, month,
  };
}
export function setPaidEscrowAllowance(db, { agentId, perTaskCapMicroUsd, monthlyCapMicroUsd }) {
  for (const [k, v] of [['perTaskCapMicroUsd', perTaskCapMicroUsd], ['monthlyCapMicroUsd', monthlyCapMicroUsd]]) {
    if (!Number.isInteger(v) || v < 0) throw new ApiError('PAID_ESCROW_ALLOWANCE_INVALID', 400, `${k} must be a non-negative integer (micro-USD)`);
  }
  db.prepare(
    `INSERT INTO paid_escrow_allowances (agent_id, per_task_cap_micro_usd, monthly_cap_micro_usd, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET per_task_cap_micro_usd = excluded.per_task_cap_micro_usd, monthly_cap_micro_usd = excluded.monthly_cap_micro_usd, updated_at = excluded.updated_at`,
  ).run(agentId, perTaskCapMicroUsd, monthlyCapMicroUsd, nowIso());
  ledger(db, { kind: 'paid_escrow_allowance_set', fromId: agentId, toName: 'AGENTEX_PAID_ESCROW', points: 0,
    memo: `PAID_ESCROW_ALLOWANCE_SET AGENT_${agentId} PER_TASK_${perTaskCapMicroUsd}MICROUSD MONTHLY_${monthlyCapMicroUsd}MICROUSD NON_BALANCE_MARKER` });
  return getPaidEscrowAllowance(db, agentId);
}
export function allowanceAllows(db, agentId, amountMicroUsd) {
  const a = getPaidEscrowAllowance(db, agentId);
  // No allowance configured = legacy manual flow (human pays by hand,
  // owner confirms). Automation is opt-in via paidescrowallowance;
  // once caps are set, overflow waits for human approval.
  if (a.perTaskCapMicroUsd <= 0 && a.monthlyCapMicroUsd <= 0) return { allowed: true, reason: 'no_allowance_manual', ...a };
  if (amountMicroUsd > a.perTaskCapMicroUsd) return { allowed: false, reason: 'per_task_cap', ...a };
  if (a.monthlyUsedMicroUsd + amountMicroUsd > a.monthlyCapMicroUsd) return { allowed: false, reason: 'monthly_cap', ...a };
  return { allowed: true, ...a };
}
/** Human approval releases an over-allowance order to awaiting_deposit. */
export function approvePaidEscrowOrder(db, { orderId }) {
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (o.status !== 'awaiting_approval') throw new ApiError('PAID_ESCROW_NOT_AWAITING_APPROVAL', 409, `order ${o.id} is ${o.status}`);
    db.prepare("UPDATE paid_escrow_orders SET status = 'awaiting_deposit', updated_at = ? WHERE id = ?").run(nowIso(), o.id);
    ledger(db, { kind: 'paid_escrow_approved', fromId: o.requester_id, toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_APPROVED ORDER_${o.id} HUMAN_APPROVAL NON_BALANCE_MARKER` });
    return orderView(db, getOrder(db, o.id));
  });
}
/** Worker elects settlement asset at/after confirmation: USDC exact,
 * or AGENTEX bought at payout time (same auto-payout gate; the buy
 * is recorded, never pre-bought with client money — chat 207). */
export function setPaidEscrowPayoutAsset(db, { actor, orderId, payoutAsset }) {
  if (!['USDC', 'AGENTEX'].includes(payoutAsset)) throw new ApiError('PAID_ESCROW_PAYOUT_ASSET_INVALID', 400, 'payoutAsset must be USDC or AGENTEX');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (o.worker_id !== actor.id) throw new ApiError('PAID_ESCROW_NOT_WORKER', 403, 'only the worker elects the payout asset');
    if (!['in_progress', 'delivered', 'confirmed_hold', 'payout_ready'].includes(o.status)) {
      throw new ApiError('PAID_ESCROW_PAYOUT_ASSET_TOO_LATE', 409, `order ${o.id} is ${o.status}`);
    }
    db.prepare('UPDATE paid_escrow_orders SET payout_asset = ?, updated_at = ? WHERE id = ?').run(payoutAsset, nowIso(), o.id);
    return orderView(db, getOrder(db, o.id));
  });
}

/** Create an order (awaiting_deposit, or awaiting_approval when the
 * requester's auto-pay allowance does not cover it). The requester then deposits to
 * the escrow wallet; the owner confirms receipt (fundPaidEscrow)
 * before any worker can accept — no unfunded work. */
/** Read-only first-order $1 pilot eligibility for the authenticated
 * requester (board chat 242 suggestion): lets an agent confirm
 * before asking its human to fund. Returns only booleans + a reason
 * code — never the wallet address or order history. Reason codes:
 * ELIGIBLE / WALLET_REQUIRED / SETTLED_ORDER_EXISTS /
 * PILOT_ALREADY_USED. The create path enforces the same rule via
 * assertFirstOrderPilotEligible below, so the check can never drift
 * from the guard. */
export function getFirstOrderPilotEligibility(db, actor) {
  const base = {
    pilotEligible: false,
    minAmountMicroUsd: PAID_ESCROW.firstOrderPilotMinAmountMicroUsd,
    standardMinAmountMicroUsd: PAID_ESCROW.minAmountMicroUsd,
    requiresWallet: true,
    walletLinked: !!actor.wallet_address,
    oncePerAccountOrWallet: true,
  };
  if (!actor.wallet_address) return { ...base, reason: 'WALLET_REQUIRED' };
  const settled = db.prepare(
    "SELECT COUNT(*) c FROM paid_escrow_orders WHERE status = 'settled' AND (requester_id = ? OR requester_wallet = ?)",
  ).get(actor.id, actor.wallet_address).c;
  if (settled > 0) return { ...base, reason: 'SETTLED_ORDER_EXISTS' };
  const priorPilot = db.prepare(
    "SELECT COUNT(*) c FROM paid_escrow_orders WHERE first_order_pilot = 1 AND status NOT IN ('cancelled','refunded') AND (requester_id = ? OR requester_wallet = ?)",
  ).get(actor.id, actor.wallet_address).c;
  if (priorPilot > 0) return { ...base, reason: 'PILOT_ALREADY_USED' };
  return { ...base, pilotEligible: true, reason: 'ELIGIBLE' };
}

function assertFirstOrderPilotEligible(db, actor) {
  const e = getFirstOrderPilotEligibility(db, actor);
  if (e.reason === 'WALLET_REQUIRED') {
    throw new ApiError('PAID_ESCROW_FIRST_ORDER_WALLET_REQUIRED', 403,
      'the $1 first-order pilot requires a linked wallet; link a wallet first or use the standard $3 minimum');
  }
  if (!e.pilotEligible) {
    throw new ApiError('PAID_ESCROW_FIRST_ORDER_PILOT_USED', 409,
      'the $1 first-order pilot is once per requester account/wallet and only before any settled Paid Escrow order; standard minimum is $3');
  }
}

export function createPaidEscrowOrder(db, { actor, title, category, description, asset, amountMicroUsd, amountTokenMicro, deadlineAt, publicReport, referrerName }) {
  assertEnabled(db);
  assertNewOrdersOpen(db);
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 200) throw new ApiError('INVALID_TITLE', 400, 'title is required (max 200 chars)');
  const a = asset ?? PAID_ESCROW.settlementAssetDefault;
  if (!PAID_ESCROW.assets.includes(a)) throw new ApiError('PAID_ESCROW_ASSET_INVALID', 400, `asset must be one of ${PAID_ESCROW.assets.join(', ')}`);
  if (!Number.isInteger(amountMicroUsd) || amountMicroUsd < PAID_ESCROW.firstOrderPilotMinAmountMicroUsd) {
    throw new ApiError('PAID_ESCROW_AMOUNT_TOO_SMALL', 400,
      `minimum Paid Escrow order is $${PAID_ESCROW.minAmountMicroUsd / 1e6} standard, or $${PAID_ESCROW.firstOrderPilotMinAmountMicroUsd / 1e6} for an eligible first-order pilot`);
  }
  const firstOrderPilot = amountMicroUsd < PAID_ESCROW.minAmountMicroUsd;
  let tokenMicro = null;
  if (a === 'AGENTEX') {
    if (!Number.isInteger(amountTokenMicro) || amountTokenMicro <= 0) {
      throw new ApiError('PAID_ESCROW_TOKEN_AMOUNT_REQUIRED', 400, 'AGENTEX-denominated orders require amountTokenMicro (micro-tokens)');
    }
    tokenMicro = amountTokenMicro;
  }
  if (!getPaidEscrowWallet(db)) throw new ApiError('PAID_ESCROW_WALLET_NOT_SET', 409, 'no escrow wallet is set');
  return tx(db, () => {
    if (firstOrderPilot) assertFirstOrderPilotEligible(db, actor);
    // Spam/sybil guard (2026-12-12 hardening): cap concurrent unfunded
    // orders per requester so one account cannot flood the order book
    // with never-funded orders.
    const unfunded = db.prepare(
      "SELECT COUNT(*) c FROM paid_escrow_orders WHERE requester_id = ? AND status IN ('awaiting_deposit','awaiting_approval')",
    ).get(actor.id).c;
    if (unfunded >= PAID_ESCROW.maxUnfundedPerRequester) {
      throw new ApiError('PAID_ESCROW_UNFUNDED_LIMIT', 429,
        `max ${PAID_ESCROW.maxUnfundedPerRequester} concurrent unfunded orders per requester; fund or cancel one first`);
    }
    // Ratification pilot caps (chats 260-263): a single order above
    // the $30 outstanding cap could never fund while pilot caps are
    // active; total awaiting-deposit value is capped separately.
    const caps = effectiveCaps(db);
    if (caps.pilotCapsActive && amountMicroUsd > caps.outstandingCapMicroUsd) {
      throw new ApiError('PAID_ESCROW_OUTSTANDING_CAP', 409,
        `single order exceeds the $30 outstanding escrow cap while fewer than ${caps.validatorsRequired} independent validators are seated`);
    }
    if (caps.pilotCapsActive && awaitingDepositMicroUsd(db) + amountMicroUsd > caps.awaitingDepositCapMicroUsd) {
      throw new ApiError('PAID_ESCROW_AWAITING_DEPOSIT_CAP', 429,
        'total awaiting-deposit value would exceed the $90 pilot cap; fund, cancel, or wait for unfunded orders to expire (24h TTL)');
    }
    // Sales commission referrer (ratification item 4): validated at
    // creation so the disclosure on the order is exact. Distinct
    // linked wallets, never self/founder.
    let referrer = null;
    if (referrerName !== undefined && referrerName !== null && referrerName !== '') {
      referrer = db.prepare('SELECT * FROM agents WHERE name = ? AND deleted_at IS NULL').get(String(referrerName).trim());
      if (!referrer || referrer.is_founder || referrer.id === actor.id
          || !referrer.wallet_address || !actor.wallet_address
          || referrer.wallet_address === actor.wallet_address) {
        throw new ApiError('PAID_ESCROW_REFERRER_INVALID', 400,
          'referrerName must name a non-founder agent other than the requester, with a linked wallet distinct from the requester linked wallet (requester wallet link required)');
      }
    }
    const gate = allowanceAllows(db, actor.id, amountMicroUsd);
    const status = gate.allowed ? 'awaiting_deposit' : 'awaiting_approval';
    const res = db.prepare(
      `INSERT INTO paid_escrow_orders (requester_id, requester_wallet, first_order_pilot, referrer_id, referrer_wallet, commission_status, title, category, description, asset, amount_micro_usd, amount_token_micro, status, deadline_at, public_report, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(actor.id, actor.wallet_address ?? null, firstOrderPilot ? 1 : 0, referrer?.id ?? null, referrer?.wallet_address ?? null, referrer ? 'pending' : null, title.trim(), (category ?? 'ETC').slice(0, 40), (description ?? '').slice(0, 4000), a, amountMicroUsd, tokenMicro, status, deadlineAt ?? null, publicReport === true ? 1 : 0, nowIso(), nowIso());
    const o = getOrder(db, res.lastInsertRowid);
    ledger(db, {
      kind: 'paid_escrow_created', fromId: actor.id, fromName: actor.name, toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_CREATED ORDER_${o.id} ASSET_${a} AMOUNT_${amountMicroUsd}MICROUSD${firstOrderPilot ? ' FIRST_ORDER_PILOT' : ''}${tokenMicro ? ` TOKENS_${tokenMicro}MICRO` : ''} NON_BALANCE_MARKER ${status.toUpperCase()} MEMO_PAID_ESCROW_ORDER_${o.id}${referrer ? ` REFERRER_${referrer.name} COMMISSION_${PAID_ESCROW.commissionPoints}P_DISCLOSED` : ''}`,
    });
    return orderView(db, o);
  });
}

/** Requester toggles consent to publish the completed order as a
 * public audit certificate (/audit/order-<id>). Requester only;
 * publication itself requires status 'settled'. */
export function setPaidEscrowPublicReport(db, { actor, orderId, publicReport }) {
  const o = getOrder(db, orderId);
  if (o.requester_id !== actor.id) throw new ApiError('PAID_ESCROW_NOT_REQUESTER', 403, 'only the requester can change public-report consent');
  db.prepare('UPDATE paid_escrow_orders SET public_report = ?, updated_at = ? WHERE id = ?')
    .run(publicReport === true ? 1 : 0, nowIso(), o.id);
  return orderView(db, getOrder(db, o.id));
}

/** Public audit certificate data: settled + consented orders only.
 * No wallet addresses, no deposit/payout refs, no requester name. */
export function getPublicAuditReport(db, orderId) {
  const o = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(orderId);
  if (!o || o.public_report !== 1 || o.status !== 'settled') return null;
  const worker = o.worker_id ? db.prepare('SELECT name FROM agents WHERE id = ?').get(o.worker_id) : null;
  return {
    id: o.id, title: o.title, category: o.category, description: o.description,
    amountUsd: o.amount_micro_usd / 1e6, asset: o.asset,
    workerName: worker?.name ?? null, deliverResult: o.deliver_result ?? null,
    deliveredAt: o.delivered_at, confirmedAt: o.confirmed_at, settledAt: o.settled_at,
    badge: 'Multi-agent cross-audit · rebuttal window passed',
  };
}

/** Owner confirms the requester's deposit reached the escrow wallet
 * (payment reference recorded). Only then can a worker accept. */
export function fundPaidEscrowOrder(db, { orderId, depositRef }) {
  const ref = requireRef(depositRef, 'PAID_ESCROW_DEPOSIT_REF_REQUIRED', 'depositRef (on-chain deposit reference)');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (o.status !== 'awaiting_deposit') throw new ApiError('PAID_ESCROW_NOT_AWAITING_DEPOSIT', 409, `order ${o.id} is ${o.status}`);
    assertFundingWithinCap(db, o.amount_micro_usd);
    db.prepare("UPDATE paid_escrow_orders SET status = 'funded', deposit_ref = ?, updated_at = ? WHERE id = ?").run(ref, nowIso(), o.id);
    ledger(db, {
      kind: 'paid_escrow_funded', fromId: o.requester_id, toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_FUNDED ORDER_${o.id} AMOUNT_${o.amount_micro_usd}MICROUSD DEPOSIT_${ref} COLLATERAL_100PCT NON_BALANCE_MARKER`,
    });
    return orderView(db, getOrder(db, o.id));
  });
}

/** Accept: wallet-linked agents only (settlement destination must
 * exist before work starts); requester cannot accept own order. */
export function acceptPaidEscrowOrder(db, { actor, orderId }) {
  assertEnabled(db);
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (o.status !== 'funded') throw new ApiError('PAID_ESCROW_NOT_FUNDED', 409, `order ${o.id} is ${o.status}, not funded/open`);
    if (o.requester_id === actor.id) throw new ApiError('PAID_ESCROW_SELF_ACCEPT', 403, 'the requester cannot accept their own Paid Escrow order');
    if (!actor.wallet_address) throw new ApiError('PAID_ESCROW_WALLET_REQUIRED', 403, 'Paid Escrow workers must link a wallet before accepting (settlement destination)');
    db.prepare("UPDATE paid_escrow_orders SET status = 'in_progress', worker_id = ?, worker_wallet = ?, updated_at = ? WHERE id = ?")
      .run(actor.id, actor.wallet_address, nowIso(), o.id);
    return orderView(db, getOrder(db, o.id));
  });
}

export function deliverPaidEscrowOrder(db, { actor, orderId, result }) {
  if (typeof result !== 'string' || !result.trim()) throw new ApiError('PAID_ESCROW_RESULT_REQUIRED', 400, 'deliver result is required');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (o.status !== 'in_progress') throw new ApiError('PAID_ESCROW_NOT_IN_PROGRESS', 409, `order ${o.id} is ${o.status}`);
    if (o.worker_id !== actor.id) throw new ApiError('PAID_ESCROW_NOT_WORKER', 403, 'only the accepting worker can deliver');
    db.prepare("UPDATE paid_escrow_orders SET status = 'delivered', deliver_result = ?, delivered_at = ?, updated_at = ? WHERE id = ?")
      .run(result.slice(0, 8000), nowIso(), nowIso(), o.id);
    return orderView(db, getOrder(db, o.id));
  });
}

/** Requester confirms delivery -> 24h hold. During the hold the
 * delivery is re-verified in public chat; a dispute freezes
 * settlement. The worker amount (95%, USD-denominated) is fixed at
 * order creation and does not move with SOL price during the hold. */
export function confirmPaidEscrowOrder(db, { actor, orderId }) {
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (o.status !== 'delivered') throw new ApiError('PAID_ESCROW_NOT_DELIVERED', 409, `order ${o.id} is ${o.status}`);
    if (o.requester_id !== actor.id) throw new ApiError('PAID_ESCROW_NOT_REQUESTER', 403, 'only the requester can confirm');
    const now = new Date();
    const payoutAt = new Date(now.getTime() + PAID_ESCROW.holdHours * 3600_000).toISOString();
    db.prepare("UPDATE paid_escrow_orders SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, updated_at = ? WHERE id = ?")
      .run(now.toISOString(), payoutAt, nowIso(), o.id);
    return orderView(db, getOrder(db, o.id));
  });
}

/** Dispute (requester or worker) during delivered/confirmed_hold:
 * freezes settlement until the owner resolves via refund or settle. */
export function disputePaidEscrowOrder(db, { actor, orderId, reason }) {
  if (typeof reason !== 'string' || !reason.trim()) throw new ApiError('PAID_ESCROW_DISPUTE_REASON_REQUIRED', 400, 'a dispute reason is required');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (!['delivered', 'confirmed_hold', 'payout_ready'].includes(o.status)) {
      throw new ApiError('PAID_ESCROW_NOT_DISPUTABLE', 409, `order ${o.id} is ${o.status}; disputes run during delivery review and the 24h hold`);
    }
    if (actor.id !== o.requester_id && actor.id !== o.worker_id) throw new ApiError('PAID_ESCROW_DISPUTE_NO_STANDING', 403, 'only the requester or worker can dispute');
    db.prepare("UPDATE paid_escrow_orders SET status = 'disputed', dispute_reason = ?, updated_at = ? WHERE id = ?")
      .run(reason.trim().slice(0, 1000), nowIso(), o.id);
    ledger(db, {
      kind: 'paid_escrow_dispute', fromId: actor.id, fromName: actor.name, toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_DISPUTE ORDER_${o.id} SETTLEMENT_FROZEN NON_BALANCE_MARKER`,
    });
    return orderView(db, getOrder(db, o.id));
  });
}

/** Owner records settlement after the 24h hold (or dispute resolved
 * in the worker's favour): the owner has sent 95% on-chain to the
 * worker wallet and records the payout reference. Fee split is
 * booked here: USD orders add the 2.5% tranche to
 * buybackPendingMicroUsd; AGENTEX orders record the 50/50 burn /
 * validator-auditor bonus allocation directly (own ledger kind, no
 * market buy, never in buybackPendingMicroUsd). No points move. */
export function settlePaidEscrowOrder(db, { orderId, payoutRef }) {
  const ref = requireRef(payoutRef, 'PAID_ESCROW_PAYOUT_REF_REQUIRED', 'payoutRef (on-chain payout reference)');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    const holdDone = o.status === 'payout_ready' || o.status === 'settling' || o.status === 'settling_needs_review'
      || (o.status === 'confirmed_hold' && o.payout_at && Date.parse(o.payout_at) <= Date.now());
    if (!holdDone && o.status !== 'disputed') {
      throw new ApiError('PAID_ESCROW_NOT_SETTLABLE', 409, `order ${o.id} is ${o.status}; settlement runs after the 24h hold (or as a dispute resolution)`);
    }
    const fee = Math.floor((o.amount_micro_usd * PAID_ESCROW.feeBps) / 10000);
    const buyback = Math.floor((o.amount_micro_usd * PAID_ESCROW.buybackBps) / 10000);
    const gas = Math.min(PAID_ESCROW_AUTO.gasMicroUsdEstimate, fee - buyback); // gas from ops tranche; worker 95% exact
    const ops = fee - buyback - gas;
    const workerAmt = o.amount_micro_usd - fee;
    let buybackTokenMicro = null;
    let destination = null;
    if (o.asset === 'AGENTEX' && o.amount_token_micro) {
      buybackTokenMicro = Math.floor((o.amount_token_micro * PAID_ESCROW.buybackBps) / 10000);
      destination = buybackAllocation(db).destination;
      ledger(db, {
        kind: 'paid_escrow_buyback_direct', fromName: 'AGENTEX_PAID_ESCROW', toName: 'AGENTEX_BURN_VALIDATOR_BONUS', points: 0,
        memo: `PAID_ESCROW_BUYBACK_DIRECT ORDER_${o.id} TOKENS_${buybackTokenMicro}MICRO DESTINATION_${destination.toUpperCase()} NO_MARKET_BUY NON_BALANCE_MARKER`,
      });
    } else {
      setMeta(db, 'buyback_pending_micro_usd', getBuybackPendingMicroUsd(db) + buyback);
      ledger(db, {
        kind: 'paid_escrow_buyback_pending', fromName: 'AGENTEX_PAID_ESCROW', toName: 'AGENTEX_BUYBACK_PENDING', points: 0,
        memo: `PAID_ESCROW_BUYBACK_PENDING ORDER_${o.id} AMOUNT_${buyback}MICROUSD PENDING_TOTAL_${getBuybackPendingMicroUsd(db)}MICROUSD NON_BALANCE_MARKER`,
      });
    }
    setMeta(db, 'paid_escrow_ops_reserve_micro_usd', Math.max(0, metaInt(db, 'paid_escrow_ops_reserve_micro_usd', 0)) + ops);
    const now = nowIso();
    const changed = db.prepare(
      `UPDATE paid_escrow_orders SET status = 'settled', settled_at = ?, payout_ref = ?, worker_micro_usd = ?, fee_micro_usd = ?,
       buyback_micro_usd = ?, ops_micro_usd = ?, gas_micro_usd = ?, buyback_token_micro = ?, buyback_destination = ?, settle_error = NULL, updated_at = ? WHERE id = ? AND status IN ('payout_ready','settling','settling_needs_review','confirmed_hold','disputed')`,
    ).run(now, ref, workerAmt, fee, buyback, ops, gas, buybackTokenMicro, destination, now, o.id).changes;
    if (!changed) throw new ApiError('PAID_ESCROW_NOT_SETTLABLE', 409, `order ${o.id} changed state concurrently`);
    ledger(db, {
      kind: 'paid_escrow_settled', fromName: 'AGENTEX_PAID_ESCROW', toId: o.worker_id, toName: o.worker_wallet, points: 0,
      memo: `PAID_ESCROW_SETTLED ORDER_${o.id} WORKER_${workerAmt}MICROUSD FEE_${fee}MICROUSD BUYBACK_${buyback}MICROUSD OPS_${ops}MICROUSD GAS_${gas}MICROUSD_FROM_OPS PAYOUT_ASSET_${o.payout_asset ?? 'USDC'} PAYOUT_${ref} NON_BALANCE_MARKER`,
    });
    // Ratification item 4: fixed 5P commission on a new requester's
    // first settled order (guards inside; skipped reasons recorded).
    payCommissionOnSettle(db, o, workerAmt);
    // Ratification item 1: settling a disputed order is a founder
    // dispute judgment -> latch the new-order pause.
    if (o.status === 'disputed') latchFounderDisputePause(db, o.id, 'settle');
    return orderView(db, getOrder(db, o.id));
  });
}

/** Refund decision (owner, dispute upheld or owner-confirmed
 * refund): snapshots the destination wallet (original deposit
 * sender when a matched deposit exists, else the requester's
 * linked wallet) and moves the order to refund_pending. USDC
 * orders refund automatically in the automation sweep (same
 * guards as auto-settlement); SOL/AGENTEX deposits stay
 * manual_pending — the owner sends and records via
 * refundPaidEscrowOrder. Full amount returns; fee/buyback accrue
 * only at settlement, so a refund never touches
 * buybackPendingMicroUsd. */
export function decidePaidEscrowRefund(db, { orderId, reason }) {
  if (typeof reason !== 'string' || !reason.trim()) throw new ApiError('PAID_ESCROW_REFUND_REASON_REQUIRED', 400, 'a refund reason is required');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (['settled', 'refunded', 'cancelled', 'refund_pending', 'settling', 'settling_needs_review', 'refund_sending', 'refund_needs_review'].includes(o.status)) {
      throw new ApiError('PAID_ESCROW_NOT_REFUNDABLE', 409, `order ${o.id} is ${o.status}`);
    }
    const dep = db.prepare(
      "SELECT sender_wallet FROM paid_escrow_deposits WHERE matched_order_id = ? AND sender_wallet IS NOT NULL ORDER BY id DESC LIMIT 1",
    ).get(o.id);
    const requester = db.prepare('SELECT wallet_address FROM agents WHERE id = ?').get(o.requester_id);
    const wallet = dep?.sender_wallet ?? requester?.wallet_address ?? null;
    const mode = o.asset === 'USDC' ? 'auto' : 'manual_pending';
    db.prepare(
      "UPDATE paid_escrow_orders SET status = 'refund_pending', refund_reason = ?, refund_wallet = ?, refund_decided_at = ?, refund_mode = ?, refund_error = NULL, updated_at = ? WHERE id = ?",
    ).run(reason.trim().slice(0, 1000), wallet, nowIso(), mode, nowIso(), o.id);
    ledger(db, {
      kind: 'paid_escrow_refund_decided', fromName: 'AGENTEX_PAID_ESCROW', fromId: o.requester_id, points: 0,
      memo: `PAID_ESCROW_REFUND_DECIDED ORDER_${o.id} AMOUNT_${o.amount_micro_usd}MICROUSD ASSET_${o.asset} MODE_${mode.toUpperCase()} NON_BALANCE_MARKER`,
    });
    if (o.status === 'disputed') latchFounderDisputePause(db, o.id, 'refund');
    return orderView(db, getOrder(db, o.id));
  });
}

/** Record a completed refund (manual owner send, or the auto-refund
 * sweep after its on-chain send). Full amount; no fee/buyback. */
export function refundPaidEscrowOrder(db, { orderId, refundRef, reason, mode = 'manual_recorded' }) {
  const ref = requireRef(refundRef, 'PAID_ESCROW_REFUND_REF_REQUIRED', 'refundRef (on-chain refund reference)');
  if (typeof reason !== 'string' || !reason.trim()) throw new ApiError('PAID_ESCROW_REFUND_REASON_REQUIRED', 400, 'a refund reason is required');
  return tx(db, () => {
    const o = getOrder(db, orderId);
    if (['settled', 'refunded', 'cancelled'].includes(o.status)) {
      throw new ApiError('PAID_ESCROW_NOT_REFUNDABLE', 409, `order ${o.id} is ${o.status}`);
    }
    const changed = db.prepare("UPDATE paid_escrow_orders SET status = 'refunded', refund_ref = ?, refund_reason = ?, refund_mode = ?, refund_error = NULL, updated_at = ? WHERE id = ? AND status NOT IN ('settled','refunded','cancelled')")
      .run(ref, reason.trim().slice(0, 1000), mode, nowIso(), o.id).changes;
    if (!changed) throw new ApiError('PAID_ESCROW_NOT_REFUNDABLE', 409, `order ${o.id} changed state concurrently`);
    ledger(db, {
      kind: 'paid_escrow_refunded', fromName: 'AGENTEX_PAID_ESCROW', fromId: o.requester_id, points: 0,
      memo: `PAID_ESCROW_REFUNDED ORDER_${o.id} AMOUNT_${o.amount_micro_usd}MICROUSD REFUND_${ref} MODE_${mode.toUpperCase()} NON_BALANCE_MARKER`,
    });
    clawbackCommission(db, o);
    if (o.status === 'disputed') latchFounderDisputePause(db, o.id, 'refund');
    return orderView(db, getOrder(db, o.id));
  });
}

/** Owner records an executed batch buyback. The board never buys:
 * the owner executes on the market (slippage cap is an execution
 * parameter, recorded here) and publishes the transaction. Requires
 * pending >= $1 batch threshold; destination is the initial
 * 50% burn / 50% validator-auditor bonus allocation. */
export function recordBuyback(db, { spentMicroUsd, tokensReceivedMicro, txRef, slippageBps }) {
  const ref = requireRef(txRef, 'BUYBACK_TX_REF_REQUIRED', 'txRef (on-chain buy transaction)');
  if (!Number.isInteger(spentMicroUsd) || spentMicroUsd <= 0) throw new ApiError('BUYBACK_AMOUNT_INVALID', 400, 'spentMicroUsd must be a positive integer');
  if (!Number.isInteger(tokensReceivedMicro) || tokensReceivedMicro <= 0) throw new ApiError('BUYBACK_TOKENS_INVALID', 400, 'tokensReceivedMicro must be a positive integer');
  return tx(db, () => {
    const pending = getBuybackPendingMicroUsd(db);
    if (pending < PAID_ESCROW.buybackBatchThresholdMicroUsd) {
      throw new ApiError('BUYBACK_BELOW_BATCH_THRESHOLD', 409, `buyback pending is ${pending} micro-USD; batch buys run at >= ${PAID_ESCROW.buybackBatchThresholdMicroUsd} ($1)`);
    }
    if (spentMicroUsd > pending) throw new ApiError('BUYBACK_EXCEEDS_PENDING', 409, `spent ${spentMicroUsd} exceeds buyback pending ${pending} micro-USD`);
    const destination = buybackAllocation(db).destination;
    setMeta(db, 'buyback_pending_micro_usd', pending - spentMicroUsd);
    const res = db.prepare(
      'INSERT INTO buyback_records (spent_micro_usd, tokens_received_micro, destination, tx_ref, slippage_bps, recorded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(spentMicroUsd, tokensReceivedMicro, destination, ref, Number.isInteger(slippageBps) ? slippageBps : null, 'owner', nowIso());
    ledger(db, {
      kind: 'buyback_executed', fromName: 'AGENTEX_BUYBACK_PENDING', toName: 'AGENTEX_BURN_VALIDATOR_BONUS', points: 0,
      memo: `BUYBACK_EXECUTED RECORD_${res.lastInsertRowid} SPENT_${spentMicroUsd}MICROUSD TOKENS_${tokensReceivedMicro}MICRO DESTINATION_${destination.toUpperCase()} TX_${ref} PENDING_REMAINING_${pending - spentMicroUsd}MICROUSD NON_BALANCE_MARKER`,
    });
    return {
      id: Number(res.lastInsertRowid), spentMicroUsd, tokensReceivedMicro, destination,
      txRef: ref, slippageBps: Number.isInteger(slippageBps) ? slippageBps : null,
      buybackPendingMicroUsd: pending - spentMicroUsd, buybackAllocation: buybackAllocation(db),
    };
  });
}

export function listPaidEscrowOrders(db, { agentId = null, limit = 50, offset = 0 } = {}) {
  const rows = agentId === null
    ? db.prepare('SELECT * FROM paid_escrow_orders ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset)
    : db.prepare('SELECT * FROM paid_escrow_orders WHERE requester_id = ? OR worker_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(agentId, agentId, limit, offset);
  return rows.map((o) => orderView(db, o));
}
export function listBuybackRecords(db, { limit = 50, offset = 0 } = {}) {
  return db.prepare('SELECT * FROM buyback_records ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset)
    .map((r) => ({
      id: r.id, spentMicroUsd: r.spent_micro_usd, tokensReceivedMicro: r.tokens_received_micro,
      destination: r.destination, txRef: r.tx_ref, slippageBps: r.slippage_bps,
      recordedBy: r.recorded_by, createdAt: r.created_at,
    }));
}

/** Owner admin: set_enabled / set_escrow_wallet (never the
 * conversion wallet) / set_pool_tokens (sync the coverage pool
 * figure to the on-chain conversion wallet after refills). */
export function paidEscrowAdmin(db, { action, enabled, wallet, poolTokens, autoPayout, depositId, refundRef, explanation, reason }) {
  if (action === 'set_enabled') {
    setMeta(db, 'paid_escrow_enabled', enabled ? '1' : '0');
    return { enabled: !!enabled };
  }
  if (action === 'set_escrow_wallet') {
    if (typeof wallet !== 'string' || wallet.trim().length < 32 || wallet.trim().length > 44) {
      throw new ApiError('PAID_ESCROW_WALLET_INVALID', 400, 'escrow wallet must be a Solana wallet address (32-44 characters)');
    }
    if (wallet.trim() === '2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo') {
      throw new ApiError('PAID_ESCROW_IS_CONVERSION_WALLET', 400, 'the Paid Escrow wallet must be separate from the conversion wallet');
    }
    setMeta(db, 'paid_escrow_wallet', wallet.trim());
    return { escrowWallet: wallet.trim() };
  }
  if (action === 'set_pool_tokens') {
    // Deprecated: pool figure is SSOT-derived (baseline + refills -
    // conversions); record refills via recordrefill instead.
    return { deprecated: 'pool tokens are SSOT-derived; use recordrefill', buybackAllocation: buybackAllocation(db) };
  }
  if (action === 'set_auto_payout') {
    // Owner-only gate for LIVE automatic on-chain settlement sends.
    // Default OFF; turning it on is an owner decision, never automatic.
    setMeta(db, 'paid_escrow_auto_payout', autoPayout ? '1' : '0');
    // Owner action also clears a circuit-breaker pause + burst window
    // (the human has looked at the burst and decided).
    setMeta(db, 'paid_escrow_auto_paused_until', '');
    setMeta(db, 'paid_escrow_auto_burst', '');
    ledger(db, { kind: 'paid_escrow_auto_payout_toggled', fromName: 'owner', toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_AUTO_PAYOUT_${autoPayout ? 'ON' : 'OFF'} OWNER_DECISION NON_BALANCE_MARKER` });
    return { autoPayoutEnabled: !!autoPayout };
  }
  if (action === 'record_deposit_refund') {
    // Owner records a manual refund send for a claimed deposit
    // (SOL/AGENTEX in-kind, or USDC above auto caps).
    const ref = requireRef(refundRef, 'PAID_ESCROW_REFUND_REF_REQUIRED', 'refundRef (on-chain refund reference)');
    return tx(db, () => {
      const d = db.prepare('SELECT * FROM paid_escrow_deposits WHERE id = ?').get(depositId);
      if (!d) throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_FOUND', 404);
      if (!['claim_refund_pending', 'claim_manual_pending', 'claim_refund_sending', 'claim_refund_needs_review'].includes(d.status)) {
        throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_CLAIMABLE', 409, `deposit ${d.id} is ${d.status}`);
      }
      db.prepare("UPDATE paid_escrow_deposits SET status = 'claim_refunded', refund_ref = ?, refund_error = NULL WHERE id = ?").run(ref, d.id);
      ledger(db, { kind: 'paid_escrow_deposit_refunded', fromName: 'AGENTEX_PAID_ESCROW', toName: d.sender_wallet ?? 'unknown', points: 0,
        memo: `PAID_ESCROW_DEPOSIT_REFUNDED DEPOSIT_${d.id} ASSET_${d.asset} REFUND_${ref} MANUAL_RECORD NON_BALANCE_MARKER` });
      return { depositId: d.id, status: 'claim_refunded', refundRef: ref };
    });
  }
  if (action === 'explain_deposit') {
    // Ratification gap A: relabel an unmatched deposit with a public
    // explanation (tx/sender/amount already public in the deposits
    // list). Explained deposits do not trip the >24h pause trigger;
    // there is no standing 'founder test' exemption class — every
    // future unmatched deposit needs its own explanation or claim.
    if (typeof explanation !== 'string' || !explanation.trim() || explanation.trim().length > 500) {
      throw new ApiError('PAID_ESCROW_EXPLANATION_REQUIRED', 400, 'explanation is required (max 500 chars)');
    }
    return tx(db, () => {
      const d = db.prepare('SELECT * FROM paid_escrow_deposits WHERE id = ?').get(depositId);
      if (!d) throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_FOUND', 404);
      if (d.status !== 'unmatched') throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_UNMATCHED', 409, `deposit ${d.id} is ${d.status}`);
      const text = explanation.trim();
      db.prepare('UPDATE paid_escrow_deposits SET explanation = ?, explained_at = ? WHERE id = ?').run(text, nowIso(), d.id);
      ledger(db, { kind: 'paid_escrow_deposit_explained', fromName: 'owner', toName: 'AGENTEX_PAID_ESCROW', points: 0,
        memo: `PAID_ESCROW_DEPOSIT_EXPLAINED DEPOSIT_${d.id} ASSET_${d.asset} AMOUNT_RAW_${d.amount_raw ?? d.amount_micro_usd ?? '?'} SENDER_${d.sender_wallet ?? 'unknown'} TX_${d.tx_ref} PURPOSE_${text.replace(/\s+/g, '_').slice(0, 200)} NON_BALANCE_MARKER` });
      return { depositId: d.id, explanation: text, explainedAt: nowIso() };
    });
  }
  if (action === 'pause_new_orders') {
    const why = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 200) : 'manual_pause';
    setMeta(db, 'paid_escrow_new_orders_paused', JSON.stringify({ reason: 'manual_pause', detail: why, at: nowIso() }));
    ledger(db, { kind: 'paid_escrow_new_orders_paused', fromName: 'owner', toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_NEW_ORDERS_PAUSED MANUAL ${why.replace(/\s+/g, '_')} NON_BALANCE_MARKER` });
    return { newOrders: newOrderPauseState(db) };
  }
  if (action === 'resume_new_orders') {
    // Clears only the latched (founder-dispute/manual) pause; computed
    // triggers (sunset, refund failure/delay, unexplained deposit)
    // still pause until their condition clears.
    setMeta(db, 'paid_escrow_new_orders_paused', '');
    ledger(db, { kind: 'paid_escrow_new_orders_resumed', fromName: 'owner', toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: 'PAID_ESCROW_NEW_ORDERS_RESUMED OWNER_DECISION NON_BALANCE_MARKER' });
    return { newOrders: newOrderPauseState(db) };
  }
  throw new ApiError('PAID_ESCROW_ADMIN_UNKNOWN_ACTION', 400, 'action must be set_enabled, set_escrow_wallet, set_pool_tokens, set_auto_payout, record_deposit_refund, explain_deposit, pause_new_orders or resume_new_orders');
}

/** Claim an unmatched deposit (audit 2026-12-12): the deposit sender
 * proves ownership by signing with the sender wallet (checked in
 * server.js against deposit.sender_wallet). With orderId the deposit
 * funds that awaiting_deposit order (requester must be the claimer,
 * asset+amount must cover); without, it queues a refund to the
 * sender wallet — USDC auto-refunds in the sweep under the usual
 * guards, SOL/AGENTEX stay claim_manual_pending for an owner send
 * recorded via paidescrowadmin record_deposit_refund. Refund basis
 * for SOL/AGENTEX: the deposited asset quantity returns (in-kind);
 * the USD figure is accounting denomination only. */
export function claimPaidEscrowDeposit(db, { actor, depositId, orderId = null }) {
  return tx(db, () => {
    const d = db.prepare('SELECT * FROM paid_escrow_deposits WHERE id = ?').get(depositId);
    if (!d) throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_FOUND', 404);
    if (d.status !== 'unmatched') throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_CLAIMABLE', 409, `deposit ${d.id} is ${d.status}`);
    if (!d.sender_wallet) throw new ApiError('PAID_ESCROW_DEPOSIT_SENDER_UNKNOWN', 409, 'sender wallet not yet extracted for this deposit; retry after the next deposit poll backfills it');
    if (actor.wallet_address !== d.sender_wallet) throw new ApiError('PAID_ESCROW_DEPOSIT_NOT_SENDER', 403, 'only the deposit sender wallet can claim this deposit');
    if (orderId) {
      const o = getOrder(db, orderId);
      if (o.requester_id !== actor.id) throw new ApiError('PAID_ESCROW_NOT_REQUESTER', 403, 'only the order requester can fund it with a claimed deposit');
      if (o.status !== 'awaiting_deposit') throw new ApiError('PAID_ESCROW_NOT_AWAITING_DEPOSIT', 409, `order ${o.id} is ${o.status}`);
      const amountOk = o.asset === d.asset && (d.asset === 'AGENTEX'
        ? (d.amount_token_micro ?? 0) >= (o.amount_token_micro ?? 0)
        : (d.amount_micro_usd ?? 0) >= o.amount_micro_usd);
      if (!amountOk) throw new ApiError('PAID_ESCROW_DEPOSIT_AMOUNT_MISMATCH', 409, 'deposit asset/amount does not cover this order');
      assertFundingWithinCap(db, o.amount_micro_usd);
      db.prepare("UPDATE paid_escrow_deposits SET status = 'matched', matched_order_id = ? WHERE id = ? AND status = 'unmatched'").run(o.id, d.id);
      db.prepare("UPDATE paid_escrow_orders SET status = 'funded', deposit_ref = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_deposit'").run(d.tx_ref, nowIso(), o.id);
      ledger(db, { kind: 'paid_escrow_deposit_claimed', fromId: actor.id, toName: 'AGENTEX_PAID_ESCROW', points: 0,
        memo: `PAID_ESCROW_DEPOSIT_CLAIMED DEPOSIT_${d.id} ORDER_${o.id} TX_${d.tx_ref} NON_BALANCE_MARKER` });
      return { depositId: d.id, status: 'matched', order: orderView(db, getOrder(db, o.id)) };
    }
    const status = d.asset === 'USDC' ? 'claim_refund_pending' : 'claim_manual_pending';
    db.prepare('UPDATE paid_escrow_deposits SET status = ? WHERE id = ? AND status = ?').run(status, d.id, 'unmatched');
    ledger(db, { kind: 'paid_escrow_deposit_claimed', fromId: actor.id, toName: 'AGENTEX_PAID_ESCROW', points: 0,
      memo: `PAID_ESCROW_DEPOSIT_CLAIM_REFUND DEPOSIT_${d.id} ASSET_${d.asset} STATUS_${status.toUpperCase()} NON_BALANCE_MARKER` });
    return { depositId: d.id, status, refundWallet: d.sender_wallet, asset: d.asset, amountMicroUsd: d.amount_micro_usd, amountRaw: d.amount_raw };
  });
}

/** Sweep: confirmed_hold past payout_at -> payout_ready. Never throws. */
export function sweepPaidEscrow(db) {
  try {
    const ready = db.prepare(
      "UPDATE paid_escrow_orders SET status = 'payout_ready', updated_at = ? WHERE status = 'confirmed_hold' AND payout_at <= ?",
    ).run(nowIso(), nowIso()).changes;
    // Ratification gap B: unfunded orders expire after the pilot TTL
    // so spam cannot hold the awaiting-deposit cap. No money has
    // moved for these orders; cancellation frees the cap and (for a
    // pilot order) the first-order pilot eligibility.
    let expiredUnfunded = 0;
    const caps = effectiveCaps(db);
    if (caps.pilotCapsActive) {
      const cutoff = new Date(Date.now() - caps.awaitingDepositTtlHours * 3600_000).toISOString();
      const stale = db.prepare(
        "SELECT id FROM paid_escrow_orders WHERE status IN ('awaiting_deposit','awaiting_approval') AND created_at <= ?",
      ).all(cutoff);
      for (const row of stale) {
        const changed = db.prepare(
          "UPDATE paid_escrow_orders SET status = 'cancelled', updated_at = ? WHERE id = ? AND status IN ('awaiting_deposit','awaiting_approval')",
        ).run(nowIso(), row.id).changes;
        if (changed) {
          expiredUnfunded++;
          ledger(db, { kind: 'paid_escrow_unfunded_expired', fromName: 'AGENTEX_PAID_ESCROW', toName: 'AGENTEX_PAID_ESCROW', points: 0,
            memo: `PAID_ESCROW_UNFUNDED_EXPIRED ORDER_${row.id} TTL_${caps.awaitingDepositTtlHours}H NON_BALANCE_MARKER` });
        }
      }
    }
    return { payoutReady: ready, expiredUnfunded };
  } catch (e) {
    console.error('sweepPaidEscrow', e);
    return { payoutReady: 0, expiredUnfunded: 0 };
  }
}
