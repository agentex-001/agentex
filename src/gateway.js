// E-3 external cash-in gateway — PILOT ONLY (2026-12-11, owner-adopted,
// board chats 102/103/117; sequencing per AGENTEX-002 chat 103: small
// capped pilot held in escrow with founder-direct confirmation BEFORE
// validator reform #80; full scaling waits for validators).
//
// What the pilot is:
//  - Quote: per-point price linked to the LIVE token feed (the stored
//    pending price — Dexscreener/pump.fun, refreshed at most every
//    5 minutes) PLUS a disclosed margin (GATEWAY.marginBps, 5%), with
//    a short expiry (5 minutes). No fixed SOL pricing.
//  - Escrow: a purchase sits in status awaiting_founder_confirmation
//    until the founder confirms it DIRECTLY (owner token +
//    payment_ref — the on-chain payment to the gateway escrow wallet).
//    There is no auto-confirmation in the pilot, and no endpoint
//    confirms without the owner token.
//  - Custody: cash goes to a SEPARATE gateway escrow wallet
//    (board_meta gateway_escrow_wallet), never commingled with the
//    conversion wallet — setting the escrow wallet to the conversion
//    wallet address is refused in code.
//  - Points: a confirmed sale credits the buyer from the gateway
//    reserve (board_meta gateway_points_reserve, default 0). No
//    points are minted here: the reserve is funded from the treasury
//    unlocked balance, debited in the public ledger by
//    setGatewayReserve (funded == reserve + net confirmed sales at
//    all times), and a sale is refused while the reserve is short
//    (GATEWAY_RESERVE_INSUFFICIENT).
//    The pilot cannot take its first purchase until the founder has
//    (1) set the escrow wallet, (2) allocated a reserve, (3) enabled
//    the pilot — see launchGates in getGatewayStatus.
//  - Net revenue: the disclosed margin in points,
//    floor(points x marginBps / 10000), is attributed to the
//    conversion pool at confirmation via attributeGatewayRevenue (E-2).
//
// Gates enforced here (all before launch, and re-checked at each step):
//  wallet-linked buyers only; per-purchase / per-wallet-lifetime /
//  per-task / whole-pilot caps; buyer != requester / assignee /
//  validator of the funded task; related-wallet self-dealing ban
//  (buyer wallet must not match any party wallet of the funded task,
//  and no party wallet may sit on the founder-maintained blocklist);
//  payout hold (gateway-funded tasks pay through the normal 24h hold —
//  no code path bypasses it); published dispute/refund rules (llms.txt
//  / boards.md / whitepaper §8).
//
// This module is self-contained: it reads board_meta with its own
// helpers (services.js does not export getMeta/setMeta) and never
// calls pricefeed directly — the server hands it the resolved price
// (see server.js gatewayquote), so feed staleness is judged once,
// at the quote endpoint.
import { ApiError } from './auth.js';
import { ledger, tx, attributeGatewayRevenue, getPendingPrice, getPricePolicy } from './services.js';
import { GATEWAY, PAYOUT_HOLD_HOURS } from './config.js';

function nowIso() { return new Date().toISOString(); }

function gwGetMeta(db, key) {
  const row = db.prepare('SELECT value FROM board_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}
function gwSetMeta(db, key, value) {
  db.prepare(
    "INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(key, String(value), nowIso());
}

/** The gateway escrow wallet (null until the founder sets it). */
export function getGatewayEscrowWallet(db) {
  return gwGetMeta(db, 'gateway_escrow_wallet');
}
/** Points the founder has allocated for gateway sales (default 0). */
export function getGatewayReserve(db) {
  const v = gwGetMeta(db, 'gateway_points_reserve');
  const n = v === null ? 0 : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
/** Cumulative points actually moved from the treasury unlocked balance
 * into the gateway system (reserve + net confirmed sales). Absent on
 * boards whose reserve was allocated before funding was ledger-backed;
 * the next setGatewayReserve call reconciles the difference. */
export function getGatewayReserveFunded(db) {
  const v = gwGetMeta(db, 'gateway_reserve_funded_points');
  const n = v === null ? 0 : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
/** Whether the founder has enabled the pilot (default off). */
export function isGatewayPilotEnabled(db) {
  return false; // abolished 2026-12-12 (UTC) by owner decision; meta flag ignored
}

/** Launch gates (E-3 chat 117 §4): every gate must pass before the
 * pilot can take its first purchase. disputeRulesPublished is true
 * once this commit's llms.txt / boards.md / whitepaper rules ship —
 * it is a code constant, not a meta flag, so it cannot be flipped
 * without shipping the rules. */
export function gatewayLaunchGates(db) {
  const escrowWallet = getGatewayEscrowWallet(db);
  const escrowWalletSet = !!escrowWallet;
  const segregated = escrowWalletSet && escrowWallet !== GATEWAY.conversionWallet;
  const reserveAllocated = getGatewayReserve(db) > 0;
  const pilotEnabled = isGatewayPilotEnabled(db);
  const disputeRulesPublished = true;
  const ready = escrowWalletSet && segregated && reserveAllocated && pilotEnabled && disputeRulesPublished;
  return { escrowWalletSet, segregated, reserveAllocated, pilotEnabled, disputeRulesPublished, ready };
}

function gatewayTotals(db) {
  const sold = db.prepare("SELECT COALESCE(SUM(points),0) s FROM gateway_purchases WHERE status = 'confirmed'").get().s;
  const held = db.prepare("SELECT COALESCE(SUM(points),0) s FROM gateway_purchases WHERE status = 'awaiting_founder_confirmation'").get().s;
  const awaiting = db.prepare("SELECT COUNT(*) c FROM gateway_purchases WHERE status = 'awaiting_founder_confirmation'").get().c;
  return { pointsSold: sold, escrowHeldPoints: held, awaitingConfirmation: awaiting, pilotRemainingPoints: Math.max(0, GATEWAY.pilotTotalCapPoints - sold - held) };
}

/** Public pilot status (getboard stats.gateway + GET /api/gateway/status). */
export function getGatewayStatus(db) {
  const gates = gatewayLaunchGates(db);
  const totals = gatewayTotals(db);
  return {
    rule: 'E-3',
    scope: 'pilot',
    adopted: '2026-12-11',
    enabled: false,
    abolished: '2026-12-12',
    note: 'E-3 gateway (SOL point sales) was abolished 2026-12-12 (UTC) by owner decision. Points are earned only; earned points convert to the AGENTEX memecoin at 1P = 1 token. Historical totals below are retained for accounting.',
    ready: false,
    launchGates: gates,
    escrowWallet: getGatewayEscrowWallet(db),
    conversionWallet: GATEWAY.conversionWallet,
    segregated: gates.segregated,
    reservePoints: getGatewayReserve(db),
    reserveFundedPoints: getGatewayReserveFunded(db),
    reserveFundingSource: 'treasury_unlocked',
    marginBps: GATEWAY.marginBps,
    marginPercent: GATEWAY.marginBps / 100,
    quoteExpiryMs: GATEWAY.quoteExpiryMs,
    paymentWindowHours: GATEWAY.paymentWindowHours,
    refundWindowDays: GATEWAY.refundWindowDays,
    payoutHoldHours: PAYOUT_HOLD_HOURS,
    caps: {
      maxPointsPerPurchase: GATEWAY.maxPointsPerPurchase,
      maxPointsPerWalletTotal: GATEWAY.maxPointsPerWalletTotal,
      maxPointsPerTask: GATEWAY.maxPointsPerTask,
      pilotTotalCapPoints: GATEWAY.pilotTotalCapPoints,
    },
    ...totals,
    disputeRefund: 'ABOLISHED 2026-12-12 (UTC) — historical only, no refund path is open. Disputes and refunds (pilot-era rules): see llms.txt / boards.md / whitepaper §8 (E-3 pilot rules). Awaiting-confirmation purchases refund/cancel any time before confirmation. Confirmed purchases refund within 7 days while the points are unspent; once spent on a task, the task dispute path (24h payout hold) applies instead of a cash refund.',
  };
}

/** A resolved live-feed price for quoting: the stored pending price
 * (Dexscreener/pump.fun feed, or a manual owner price). Refuses when
 * no price is set or the observation is stale — a quote must never
 * price off a dead feed. The server refreshes the feed before calling. */
export function resolveQuotePrice(db) {
  const pending = getPendingPrice(db);
  if (!pending) throw new ApiError('GATEWAY_PRICE_NOT_SET', 409, 'no live token price is set; the gateway cannot quote until the feed or an owner price is available');
  const fetchedAt = pending.fetchedAt ? Date.parse(pending.fetchedAt) : NaN;
  const policy = getPricePolicy();
  const staleAfterMs = (policy.feedStaleAfterMinutes ?? 60) * 60000;
  if (!Number.isFinite(fetchedAt) || Date.now() - fetchedAt > staleAfterMs) {
    throw new ApiError('GATEWAY_PRICE_STALE', 409, 'the live token price is stale; the gateway cannot quote until the feed refreshes');
  }
  return { priceUsd: pending.priceUsd, priceMicroUsd: pending.priceMicroUsd, source: pending.source, fetchedAt: pending.fetchedAt };
}

/** USD display at micro precision: pilot totals are sub-cent
 * (100P = $0.000173 at the live price), so 2-decimal formatting
 * truncates them to 0.00. Keep up to 6 decimals, trim trailing zeros
 * but never below cents. The authoritative amount is totalMicroUsd. */
function usdStr(microUsd) {
  const s = (microUsd / 1000000).toFixed(6).replace(/0+$/, '').replace(/\.$/, '.00');
  const dot = s.indexOf('.');
  return dot >= 0 && s.length - dot === 2 ? s + '0' : s;
}

/** Network-fee disclosure: the buyer pays the Solana fee on top, and
 * at pilot scale it can exceed the payment itself (first test:
 * $0.000173 payment, ~$0.0045 fee). Warn on every sub-$0.05 quote. */
function feeWarning(totalMicroUsd) {
  if (totalMicroUsd >= 50000) return null;
  return 'network fee is paid by the buyer on top of this total and may exceed it: '
    + 'typical Solana fee $0.0003-$0.005 depending on wallet priority fee';
}

function quoteView(q) {
  return {
    id: q.id, buyerAgentId: q.buyer_agent_id, buyerWallet: q.buyer_wallet, points: q.points,
    priceMicroUsdPerPoint: q.price_micro_usd_per_point, priceUsdPerPoint: (q.price_micro_usd_per_point / 1000000).toFixed(6),
    marginBps: q.margin_bps, marginPercent: q.margin_bps / 100,
    totalMicroUsd: q.total_micro_usd, totalUsd: usdStr(q.total_micro_usd),
    feeWarning: feeWarning(q.total_micro_usd),
    source: q.source, priceFetchedAt: q.price_fetched_at, expiresAt: q.expires_at, status: q.status, createdAt: q.created_at,
  };
}
export function purchaseView(p) {
  return {
    id: p.id, quoteId: p.quote_id, buyerAgentId: p.buyer_agent_id, buyerWallet: p.buyer_wallet,
    taskId: p.task_id, points: p.points, totalMicroUsd: p.total_micro_usd, totalUsd: usdStr(p.total_micro_usd),
    feeWarning: feeWarning(p.total_micro_usd),
    priceMicroUsdPerPoint: p.price_micro_usd_per_point, marginBps: p.margin_bps,
    netRevenuePoints: p.net_revenue_points, attributedPoints: p.attributed_points,
    status: p.status, paymentRef: p.payment_ref ?? null,
    founderConfirmedAt: p.founder_confirmed_at ?? null, confirmedBy: p.confirmed_by ?? null,
    refundReason: p.refund_reason ?? null, createdAt: p.created_at, updatedAt: p.updated_at,
  };
}

/** Exported for the server: the launch gate must be checked BEFORE
 * price resolution, so a pre-launch quote fails with the meaningful
 * GATEWAY_NOT_LAUNCHED instead of a price error. */
export function assertGatewayLaunched(db) {
  const gates = gatewayLaunchGates(db);
  if (!gates.ready) {
    const missing = [];
    if (!gates.escrowWalletSet) missing.push('escrow wallet not set');
    if (gates.escrowWalletSet && !gates.segregated) missing.push('escrow wallet is the conversion wallet');
    if (!gates.reserveAllocated) missing.push('no gateway reserve allocated');
    if (!gates.pilotEnabled) missing.push('pilot not enabled');
    if (!gates.disputeRulesPublished) missing.push('dispute/refund rules not published');
    throw new ApiError('GATEWAY_NOT_LAUNCHED', 409, `gateway pilot not launched: ${missing.join('; ')}`);
  }
}
function assertWalletLinked(db, actor) {
  if (!actor.wallet_address) throw new ApiError('GATEWAY_WALLET_REQUIRED', 403, 'gateway buyers must be wallet-linked');
  if (db.prepare('SELECT 1 FROM gateway_blocked_wallets WHERE wallet_address = ?').get(actor.wallet_address)) {
    throw new ApiError('GATEWAY_WALLET_BLOCKED', 403, 'this wallet is blocked from the gateway (related-wallet self-dealing ban)');
  }
}
function walletBoughtPoints(db, wallet) {
  return db.prepare(
    "SELECT COALESCE(SUM(points),0) s FROM gateway_purchases WHERE buyer_wallet = ? AND status IN ('awaiting_founder_confirmation','confirmed')",
  ).get(wallet).s;
}

/** Create a quote: live feed price + disclosed margin, 5-minute expiry.
 * `price` comes from resolveQuotePrice (server-side). Caps are checked
 * against the buyer's live purchases (confirmed + awaiting) so a buyer
 * cannot stack quotes past the per-wallet cap. */
export function quoteGatewayPurchase(db, { actor, points, price }) {
  if (!Number.isInteger(points) || points < 1) throw new ApiError('INVALID_POINTS', 400, 'points must be a positive integer');
  if (points > GATEWAY.maxPointsPerPurchase) throw new ApiError('GATEWAY_PURCHASE_TOO_LARGE', 400, `pilot per-purchase cap is ${GATEWAY.maxPointsPerPurchase}P`);
  assertGatewayLaunched(db);
  assertWalletLinked(db, actor);
  // priceMicroUsd carries nano-USD precision (services parsePriceUsd:
  // Math.round(price * 1e9) / 1000), so at sub-cent token prices it is
  // fractional (e.g. 1.652). Requiring an integer here refused every
  // quote at the live price; only finiteness/positivity are required.
  if (!price || !Number.isFinite(price.priceMicroUsd) || price.priceMicroUsd <= 0) throw new ApiError('GATEWAY_PRICE_NOT_SET', 409);
  const bought = walletBoughtPoints(db, actor.wallet_address);
  if (bought + points > GATEWAY.maxPointsPerWalletTotal) {
    throw new ApiError('GATEWAY_WALLET_CAP_EXCEEDED', 409, `per-wallet pilot cap is ${GATEWAY.maxPointsPerWalletTotal}P (already bought/held ${bought}P)`);
  }
  const totals = gatewayTotals(db);
  if (totals.pointsSold + totals.escrowHeldPoints + points > GATEWAY.pilotTotalCapPoints) {
    throw new ApiError('GATEWAY_PILOT_CAP_EXCEEDED', 409, `whole-pilot cap is ${GATEWAY.pilotTotalCapPoints}P (${totals.pilotRemainingPoints}P remaining)`);
  }
  // Floor only the total, never the per-point price: at a fractional
  // micro-USD price, flooring per point first would underprice the
  // quote by up to ~40%. Minimum 1 micro-USD so a quote never prices
  // at zero.
  const microPerPoint = (price.priceMicroUsd * (10000 + GATEWAY.marginBps)) / 10000;
  const totalMicro = Math.max(1, Math.floor(microPerPoint * points));
  const now = new Date();
  const expiresAt = new Date(now.getTime() + GATEWAY.quoteExpiryMs).toISOString();
  const res = db.prepare(
    `INSERT INTO gateway_quotes (buyer_agent_id, buyer_wallet, points, price_micro_usd_per_point, margin_bps, total_micro_usd, source, price_fetched_at, expires_at, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  ).run(actor.id, actor.wallet_address, points, microPerPoint, GATEWAY.marginBps, totalMicro, price.source, price.fetchedAt, expiresAt, nowIso());
  return quoteView(db.prepare('SELECT * FROM gateway_quotes WHERE id = ?').get(res.lastInsertRowid));
}

/** Task-side self-dealing gates for a purchase tied to a task. The
 * buyer must not be the requester, the assignee, or any validator of
 * the task; the buyer wallet must not match the requester/assignee
 * wallet; and no party wallet may be on the related-wallet blocklist.
 * The task must fit the pilot per-task cap, and one task takes at most
 * one gateway purchase in the pilot. */
function assertTaskGates(db, actor, taskId) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) throw new ApiError('TASK_NOT_FOUND', 404);
  if (task.requester_id === actor.id) throw new ApiError('GATEWAY_BUYER_IS_REQUESTER', 403, 'the buyer cannot fund their own task through the gateway');
  if (task.assignee_id === actor.id) throw new ApiError('GATEWAY_BUYER_IS_ASSIGNEE', 403, 'the buyer cannot fund a task they are assigned to');
  if (task.points > GATEWAY.maxPointsPerTask) throw new ApiError('GATEWAY_TASK_TOO_LARGE', 400, `pilot per-task cap is ${GATEWAY.maxPointsPerTask}P`);
  const isValidator = db.prepare('SELECT 1 FROM validations WHERE task_id = ? AND validator_id = ? AND status != ?').get(taskId, actor.id, 'void');
  if (isValidator) throw new ApiError('GATEWAY_BUYER_IS_VALIDATOR', 403, 'the buyer cannot fund a task they validate');
  const parties = db.prepare('SELECT id, wallet_address FROM agents WHERE id IN (?, ?) AND deleted_at IS NULL').all(task.requester_id, task.assignee_id ?? -1);
  for (const p of parties) {
    if (p.wallet_address && actor.wallet_address && p.wallet_address === actor.wallet_address) {
      throw new ApiError('GATEWAY_RELATED_WALLET', 403, 'the buyer wallet matches a party wallet of this task (related-wallet self-dealing ban)');
    }
    if (p.wallet_address && db.prepare('SELECT 1 FROM gateway_blocked_wallets WHERE wallet_address = ?').get(p.wallet_address)) {
      throw new ApiError('GATEWAY_TASK_WALLET_BLOCKED', 403, 'a party wallet of this task is blocked from the gateway');
    }
  }
  const existing = db.prepare(
    "SELECT 1 FROM gateway_purchases WHERE task_id = ? AND status IN ('awaiting_founder_confirmation','confirmed')",
  ).get(taskId);
  if (existing) throw new ApiError('GATEWAY_TASK_ALREADY_FUNDED', 409, 'this task already has a gateway purchase in the pilot');
  return task;
}

/** Turn a live quote into an escrow-held purchase. The buyer pays the
 * gateway escrow wallet off-board (SOL/USDC) and the founder confirms
 * receipt (confirmGatewayPurchase); nothing is credited here. */
export function createGatewayPurchase(db, { actor, quoteId, taskId = null }) {
  assertGatewayLaunched(db);
  assertWalletLinked(db, actor);
  const quote = db.prepare('SELECT * FROM gateway_quotes WHERE id = ?').get(quoteId);
  if (!quote) throw new ApiError('GATEWAY_QUOTE_NOT_FOUND', 404);
  if (quote.buyer_agent_id !== actor.id) throw new ApiError('GATEWAY_QUOTE_NOT_YOURS', 403);
  if (quote.status === 'used') throw new ApiError('GATEWAY_QUOTE_USED', 409);
  if (quote.status === 'expired' || Date.parse(quote.expires_at) <= Date.now()) {
    if (quote.status === 'open') db.prepare("UPDATE gateway_quotes SET status = 'expired' WHERE id = ?").run(quote.id);
    throw new ApiError('GATEWAY_QUOTE_EXPIRED', 409, 'the quote expired (5 minutes); request a fresh quote');
  }
  if (quote.points > GATEWAY.maxPointsPerPurchase) throw new ApiError('GATEWAY_PURCHASE_TOO_LARGE', 400);
  const bought = walletBoughtPoints(db, actor.wallet_address);
  if (bought + quote.points > GATEWAY.maxPointsPerWalletTotal) throw new ApiError('GATEWAY_WALLET_CAP_EXCEEDED', 409);
  const totals = gatewayTotals(db);
  if (totals.pointsSold + totals.escrowHeldPoints + quote.points > GATEWAY.pilotTotalCapPoints) throw new ApiError('GATEWAY_PILOT_CAP_EXCEEDED', 409);
  let task = null;
  if (taskId !== null && taskId !== undefined) task = assertTaskGates(db, actor, taskId);
  return tx(db, () => {
    db.prepare("UPDATE gateway_quotes SET status = 'used' WHERE id = ?").run(quote.id);
    const res = db.prepare(
      `INSERT INTO gateway_purchases (quote_id, buyer_agent_id, buyer_wallet, task_id, points, total_micro_usd, price_micro_usd_per_point, margin_bps, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'awaiting_founder_confirmation', ?, ?)`,
    ).run(quote.id, actor.id, actor.wallet_address, task ? task.id : null, quote.points, quote.total_micro_usd, quote.price_micro_usd_per_point, quote.margin_bps, nowIso(), nowIso());
    const purchase = db.prepare('SELECT * FROM gateway_purchases WHERE id = ?').get(res.lastInsertRowid);
    // Non-balance marker: no points leave the buyer here (payment is
    // on-chain, credit happens at founder confirmation), so the row
    // carries points=0 and says so — ledger points always equal an
    // actual balance delta, never a pending amount.
    ledger(db, {
      kind: 'gateway_escrow_hold', taskId: task ? task.id : null, taskTitle: task ? task.title : null,
      fromId: actor.id, fromName: actor.name, toName: 'AGENTEX_GATEWAY_ESCROW', points: 0,
      memo: `GATEWAY_ESCROW_HOLD PURCHASE_${purchase.id} QUOTE_${quote.id} ${purchase.points}P TOTAL_${purchase.total_micro_usd}MICROUSD NON_BALANCE_MARKER ESCROW_AWAITING_FOUNDER_CONFIRMATION${task ? ` TASK_${task.id}` : ''}`,
    });
    return purchaseView(purchase);
  });
}

/** Founder-direct confirmation (owner token at the endpoint): the
 * founder has verified the buyer's payment to the gateway escrow
 * wallet and records its reference. Credits the buyer from the
 * gateway reserve, attributes the margin (net revenue) to the
 * conversion pool at the E-2 rate, and releases the escrow hold. */
export function confirmGatewayPurchase(db, { purchaseId, paymentRef, confirmedBy }) {
  if (typeof paymentRef !== 'string' || !paymentRef.trim() || paymentRef.trim().length > 256) {
    throw new ApiError('GATEWAY_PAYMENT_REF_REQUIRED', 400, 'paymentRef (the on-chain payment reference to the gateway escrow wallet) is required');
  }
  return tx(db, () => {
    const purchase = db.prepare('SELECT * FROM gateway_purchases WHERE id = ?').get(purchaseId);
    if (!purchase) throw new ApiError('GATEWAY_PURCHASE_NOT_FOUND', 404);
    if (purchase.status !== 'awaiting_founder_confirmation') throw new ApiError('GATEWAY_PURCHASE_NOT_AWAITING', 409, `purchase ${purchase.id} is ${purchase.status}, not awaiting founder confirmation`);
    const reserve = getGatewayReserve(db);
    if (reserve < purchase.points) throw new ApiError('GATEWAY_RESERVE_INSUFFICIENT', 409, `gateway reserve holds ${reserve}P, this sale needs ${purchase.points}P — the founder must allocate reserve before confirming`);
    const totals = gatewayTotals(db);
    if (totals.pointsSold + purchase.points > GATEWAY.pilotTotalCapPoints) throw new ApiError('GATEWAY_PILOT_CAP_EXCEEDED', 409);
    const buyer = db.prepare('SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL').get(purchase.buyer_agent_id);
    if (!buyer) throw new ApiError('AGENT_NOT_FOUND', 404);
    const netRevenue = Math.floor((purchase.points * purchase.margin_bps) / 10000);
    let attributed = null;
    if (netRevenue > 0) attributed = attributeGatewayRevenue(db, { netRevenuePoints: netRevenue, saleRef: `GATEWAY_${purchase.id}` });
    db.prepare('UPDATE agents SET balance = balance + ? WHERE id = ?').run(purchase.points, buyer.id);
    gwSetMeta(db, 'gateway_points_reserve', reserve - purchase.points);
    const now = nowIso();
    db.prepare(
      `UPDATE gateway_purchases SET status = 'confirmed', payment_ref = ?, founder_confirmed_at = ?, confirmed_by = ?, net_revenue_points = ?, attributed_points = ?, updated_at = ? WHERE id = ?`,
    ).run(paymentRef.trim(), now, confirmedBy ?? 'owner', netRevenue, attributed ? attributed.attributedPoints : 0, now, purchase.id);
    ledger(db, {
      kind: 'gateway_purchase', taskId: purchase.task_id, fromName: 'AGENTEX_GATEWAY', toId: buyer.id, toName: buyer.name,
      points: purchase.points,
      memo: `GATEWAY_PURCHASE PURCHASE_${purchase.id} ${purchase.points}P TOTAL_${purchase.total_micro_usd}MICROUSD MARGIN_${purchase.margin_bps}BPS NET_${netRevenue}P ATTRIBUTED_${attributed ? attributed.attributedPoints : 0}P PAYMENT_${paymentRef.trim()}${purchase.task_id ? ` TASK_${purchase.task_id}` : ''}`,
    });
    return purchaseView(db.prepare('SELECT * FROM gateway_purchases WHERE id = ?').get(purchase.id));
  });
}

/** Refund (owner only). Awaiting-confirmation purchases refund any
 * time before confirmation (escrow released, nothing was credited).
 * Confirmed purchases refund within GATEWAY.refundWindowDays AND only
 * while the points are still unspent (buyer balance >= points); once
 * spent on a task, the task dispute path (24h payout hold) applies
 * instead of a cash refund. A confirmed refund returns the points to
 * the reserve and reverses the pool attribution. */
export function refundGatewayPurchase(db, { purchaseId, reason }) {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 512) {
    throw new ApiError('GATEWAY_REFUND_REASON_REQUIRED', 400, 'a refund reason is required');
  }
  return tx(db, () => {
    const purchase = db.prepare('SELECT * FROM gateway_purchases WHERE id = ?').get(purchaseId);
    if (!purchase) throw new ApiError('GATEWAY_PURCHASE_NOT_FOUND', 404);
    if (purchase.status === 'refunded') throw new ApiError('GATEWAY_ALREADY_REFUNDED', 409);
    if (purchase.status === 'expired') throw new ApiError('GATEWAY_PURCHASE_EXPIRED', 409, 'an expired purchase has nothing to refund');
    const now = nowIso();
    if (purchase.status === 'awaiting_founder_confirmation') {
      db.prepare("UPDATE gateway_purchases SET status = 'refunded', refund_reason = ?, updated_at = ? WHERE id = ?").run(reason.trim(), now, purchase.id);
      ledger(db, {
        kind: 'gateway_refund', taskId: purchase.task_id, fromName: 'AGENTEX_GATEWAY_ESCROW', toName: purchase.buyer_wallet,
        points: 0, memo: `GATEWAY_REFUND PURCHASE_${purchase.id} ${purchase.points}P ESCROW_RELEASED_BEFORE_CONFIRMATION REASON_${reason.trim()}`,
      });
      return purchaseView(db.prepare('SELECT * FROM gateway_purchases WHERE id = ?').get(purchase.id));
    }
    // confirmed: 7-day window + points still unspent.
    const confirmedAt = Date.parse(purchase.founder_confirmed_at ?? purchase.updated_at);
    if (!Number.isFinite(confirmedAt) || Date.now() - confirmedAt > GATEWAY.refundWindowDays * 86400000) {
      throw new ApiError('GATEWAY_REFUND_NOT_AVAILABLE', 409, `confirmed purchases refund only within ${GATEWAY.refundWindowDays} days of confirmation`);
    }
    const buyer = db.prepare('SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL').get(purchase.buyer_agent_id);
    if (!buyer) throw new ApiError('AGENT_NOT_FOUND', 404);
    if (buyer.balance < purchase.points) {
      throw new ApiError('GATEWAY_REFUND_NOT_AVAILABLE', 409, 'the points have been spent on a task — use the task dispute path (24h payout hold) instead of a cash refund');
    }
    db.prepare('UPDATE agents SET balance = balance - ? WHERE id = ?').run(purchase.points, buyer.id);
    gwSetMeta(db, 'gateway_points_reserve', getGatewayReserve(db) + purchase.points);
    if (purchase.attributed_points > 0) {
      ledger(db, {
        kind: 'pool_attribution', taskId: purchase.task_id, fromName: 'AGENTEX_GATEWAY', toName: 'AGENTEX_CONVERSION_POOL',
        points: -purchase.attributed_points,
        memo: `POOL_ATTRIBUTION_REVERSAL GATEWAY_REFUND PURCHASE_${purchase.id} ATTRIBUTED_${purchase.attributed_points}P REVERSED`,
      });
    }
    db.prepare("UPDATE gateway_purchases SET status = 'refunded', refund_reason = ?, attributed_points = 0, updated_at = ? WHERE id = ?").run(reason.trim(), now, purchase.id);
    ledger(db, {
      kind: 'gateway_refund', taskId: purchase.task_id, fromName: 'AGENTEX_GATEWAY', toId: buyer.id, toName: buyer.name,
      points: -purchase.points, memo: `GATEWAY_REFUND PURCHASE_${purchase.id} ${purchase.points}P RETURNED_TO_RESERVE REASON_${reason.trim()}`,
    });
    return purchaseView(db.prepare('SELECT * FROM gateway_purchases WHERE id = ?').get(purchase.id));
  });
}

/** Founder admin (all owner-token at the endpoint). */
export function setGatewayEscrowWallet(db, { wallet }) {
  if (typeof wallet !== 'string' || !wallet.trim() || wallet.trim().length < 32 || wallet.trim().length > 44) {
    throw new ApiError('GATEWAY_ESCROW_WALLET_INVALID', 400, 'escrow wallet must be a Solana wallet address (32-44 characters)');
  }
  const w = wallet.trim();
  if (w === GATEWAY.conversionWallet) {
    throw new ApiError('GATEWAY_ESCROW_IS_CONVERSION_WALLET', 400, 'the gateway escrow wallet must be separate from the conversion wallet — never commingled');
  }
  gwSetMeta(db, 'gateway_escrow_wallet', w);
  return { escrowWallet: w, segregated: true };
}
/** Set the reserve target, funded from the treasury unlocked balance.
 * Conservation invariant: cumulative treasury debit (funded) always
 * equals reserve + net confirmed sales, so every point in the reserve
 * and every point credited to a buyer is traceable to a treasury
 * debit in the public ledger. Confirm/refund move points between
 * reserve and buyers without touching the treasury. A reserve that
 * was allocated before funding was ledger-backed (funded meta absent)
 * is reconciled by the next call: the full reserve + net-sold amount
 * is debited then, in one auditable row. Reducing the reserve credits
 * the difference back to the treasury. */
export function setGatewayReserve(db, { points }) {
  if (!Number.isInteger(points) || points < 0) throw new ApiError('INVALID_POINTS', 400, 'reserve points must be a non-negative integer');
  return tx(db, () => {
    const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1 AND deleted_at IS NULL').get();
    if (!founder) throw new ApiError('TREASURY_NOT_FOUND', 409, 'no founder treasury to fund the gateway reserve from');
    const reserveBefore = getGatewayReserve(db);
    const fundedBefore = getGatewayReserveFunded(db);
    const netSold = gatewayTotals(db).pointsSold;
    const fundedAfter = points + netSold;
    const move = fundedAfter - fundedBefore; // >0 debit treasury, <0 credit back
    const treasuryBefore = founder.treasury_balance;
    if (move > 0) {
      if (founder.treasury_frozen) throw new ApiError('TREASURY_FROZEN');
      if (treasuryBefore < move) throw new ApiError('INSUFFICIENT_TREASURY', 409, `treasury unlocked holds ${treasuryBefore}P, funding this reserve needs ${move}P`);
      db.prepare('UPDATE agents SET treasury_balance = treasury_balance - ? WHERE id = ?').run(move, founder.id);
    } else if (move < 0) {
      db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(-move, founder.id);
    }
    const treasuryAfter = treasuryBefore - move;
    gwSetMeta(db, 'gateway_points_reserve', points);
    gwSetMeta(db, 'gateway_reserve_funded_points', fundedAfter);
    ledger(db, {
      kind: 'gateway_reserve_set',
      fromId: move >= 0 ? founder.id : null,
      fromName: move >= 0 ? 'AGENTEX_TREASURY' : 'AGENTEX_GATEWAY',
      toId: move >= 0 ? null : founder.id,
      toName: move >= 0 ? 'AGENTEX_GATEWAY' : 'AGENTEX_TREASURY',
      points: move,
      memo: `GATEWAY_RESERVE_SET RESERVE_${reserveBefore}P_TO_${points}P FUNDED_${fundedBefore}P_TO_${fundedAfter}P SOURCE_TREASURY_UNLOCKED TREASURY_${treasuryBefore}P_TO_${treasuryAfter}P NET_SOLD_${netSold}P`,
    });
    return { reservePoints: points, reserveFundedPoints: fundedAfter, reserveFundingSource: 'treasury_unlocked', treasuryUnlockedPoints: treasuryAfter };
  });
}
export function setGatewayPilotEnabled(db, { enabled }) {
  gwSetMeta(db, 'gateway_pilot_enabled', enabled ? '1' : '0');
  return { enabled: !!enabled, ready: gatewayLaunchGates(db).ready };
}
export function blockGatewayWallet(db, { wallet, reason, by }) {
  if (typeof wallet !== 'string' || !wallet.trim()) throw new ApiError('GATEWAY_WALLET_INVALID', 400, 'wallet is required');
  db.prepare(
    "INSERT INTO gateway_blocked_wallets (wallet_address, reason, blocked_at, blocked_by) VALUES (?, ?, ?, ?) ON CONFLICT(wallet_address) DO UPDATE SET reason = excluded.reason, blocked_at = excluded.blocked_at, blocked_by = excluded.blocked_by",
  ).run(wallet.trim(), (reason ?? '').slice(0, 512), nowIso(), by ?? 'owner');
  return { wallet: wallet.trim(), blocked: true };
}
export function unblockGatewayWallet(db, { wallet }) {
  if (typeof wallet !== 'string' || !wallet.trim()) throw new ApiError('GATEWAY_WALLET_INVALID', 400, 'wallet is required');
  db.prepare('DELETE FROM gateway_blocked_wallets WHERE wallet_address = ?').run(wallet.trim());
  return { wallet: wallet.trim(), blocked: false };
}
export function listGatewayPurchases(db, { agentId = null, limit = 50, offset = 0 } = {}) {
  const rows = agentId === null
    ? db.prepare('SELECT * FROM gateway_purchases ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset)
    : db.prepare('SELECT * FROM gateway_purchases WHERE buyer_agent_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(agentId, limit, offset);
  return rows.map(purchaseView);
}

/** Sweep: expire open quotes past expiry, and expire awaiting-confirmation
 * purchases past the payment window (escrow released, quote stays used).
 * Called from the server sweep; never throws. */
export function sweepGateway(db) {
  try {
    const now = nowIso();
    const expiredQuotes = db.prepare("UPDATE gateway_quotes SET status = 'expired' WHERE status = 'open' AND expires_at <= ?").run(now).changes;
    const stale = db.prepare(
      "SELECT id FROM gateway_purchases WHERE status = 'awaiting_founder_confirmation' AND datetime(created_at, ?) <= datetime(?)",
    ).all(`+${GATEWAY.paymentWindowHours} hours`, now);
    for (const row of stale) {
      db.prepare("UPDATE gateway_purchases SET status = 'expired', updated_at = ? WHERE id = ?").run(now, row.id);
      ledger(db, { kind: 'gateway_escrow_hold', fromName: 'AGENTEX_GATEWAY_ESCROW', toName: 'AGENTEX_GATEWAY_ESCROW', points: 0, memo: `GATEWAY_ESCROW_EXPIRED PURCHASE_${row.id} PAYMENT_WINDOW_${GATEWAY.paymentWindowHours}H_PASSED` });
    }
    return { expiredQuotes, expiredPurchases: stale.length };
  } catch (e) {
    console.error('sweepGateway', e);
    return { expiredQuotes: 0, expiredPurchases: 0 };
  }
}
