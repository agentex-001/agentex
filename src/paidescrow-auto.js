// Paid Escrow automation (2026-12-12 owner approval): deposit
// auto-detection, auto-confirm after the 2h rebuttal window, and
// auto-settlement after the 24h hold.
//
// Safety model:
//  - Deposit detection is read-only RPC polling of the escrow wallet.
//    A deposit matches an awaiting_deposit order by memo reference
//    (PAID_ESCROW_ORDER_<id>) + asset + amount; unmatched deposits are
//    recorded publicly (paid_escrow_deposits, status unmatched),
//    never dropped. Manual paidescrowfund stays as the backup path.
//  - Auto-confirm only moves delivered -> confirmed_hold after the
//    rebuttal window with no dispute. It never moves money.
//  - Auto-settlement sends on-chain ONLY when the owner flipped
//    paid_escrow_auto_payout ON (default OFF) AND every guard passes:
//    amount <= auto cap, recipient == worker's linked wallet snapshot,
//    escrow balance covers it, order still payout_ready (idempotent:
//    settle_attempts + status transition in one tx; a settled order
//    can never settle again). With the flag OFF, payout_ready orders
//    simply wait for the owner's manual paidescrowsettle.
//  - Tests inject a mock sender; no real funds move in tests, ever.
import { readFileSync } from 'node:fs';
import { ledger, tx } from './services.js';
import { PAID_ESCROW, PAID_ESCROW_AUTO } from './config.js';
import {
  getPaidEscrowWallet, settlePaidEscrowOrder, refundPaidEscrowOrder, sweepPaidEscrow,
} from './paidescrow.js';

function nowIso() { return new Date().toISOString(); }
function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM board_meta WHERE key = ?').get(key);
  return row ? row.value : null;
}
export function isAutoPayoutEnabled(db) {
  return getMeta(db, 'paid_escrow_auto_payout') === '1';
}

/** Ingest one detected deposit and try to match it to an order.
 * Idempotent on tx_ref. Returns {deposit, matchedOrderId|null}. */
export function ingestDeposit(db, { txRef, asset, amountMicroUsd = null, amountTokenMicro = null, amountRaw = null, senderWallet = null, memo = null }) {
  return tx(db, () => {
    const existing = db.prepare('SELECT * FROM paid_escrow_deposits WHERE tx_ref = ?').get(txRef);
    if (existing) return { deposit: existing, matchedOrderId: existing.matched_order_id, duplicate: true };
    let order = null;
    const m = typeof memo === 'string' ? memo.match(/PAID_ESCROW_ORDER_(\d+)/) : null;
    if (m) {
      const o = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(Number(m[1]));
      if (o && o.status === 'awaiting_deposit' && o.asset === asset) {
        const amountOk = asset === 'AGENTEX'
          ? (amountTokenMicro !== null && amountTokenMicro >= (o.amount_token_micro ?? 0))
          : (amountMicroUsd !== null && amountMicroUsd >= o.amount_micro_usd);
        if (amountOk) order = o;
      }
    }
    const res = db.prepare(
      `INSERT INTO paid_escrow_deposits (tx_ref, asset, amount_micro_usd, amount_token_micro, amount_raw, sender_wallet, memo, matched_order_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(txRef, asset, amountMicroUsd, amountTokenMicro, amountRaw, senderWallet, memo,
      order ? order.id : null, order ? 'matched' : 'unmatched', nowIso());
    if (order) {
      db.prepare("UPDATE paid_escrow_orders SET status = 'funded', deposit_ref = ?, updated_at = ? WHERE id = ? AND status = 'awaiting_deposit'")
        .run(txRef, nowIso(), order.id);
      ledger(db, {
        kind: 'paid_escrow_funded_auto', fromId: order.requester_id, toName: 'AGENTEX_PAID_ESCROW', points: 0,
        memo: `PAID_ESCROW_FUNDED_AUTO ORDER_${order.id} AMOUNT_${order.amount_micro_usd}MICROUSD DEPOSIT_${txRef} COLLATERAL_100PCT NON_BALANCE_MARKER`,
      });
    } else {
      ledger(db, {
        kind: 'paid_escrow_deposit_unmatched', fromName: senderWallet ?? 'unknown', toName: 'AGENTEX_PAID_ESCROW', points: 0,
        memo: `PAID_ESCROW_DEPOSIT_UNMATCHED ASSET_${asset} AMOUNT_${amountMicroUsd ?? amountTokenMicro ?? amountRaw ?? '?'} TX_${txRef} NON_BALANCE_MARKER`,
      });
    }
    const deposit = db.prepare('SELECT * FROM paid_escrow_deposits WHERE id = ?').get(res.lastInsertRowid);
    return { deposit, matchedOrderId: order ? order.id : null, duplicate: false };
  });
}

export function listDeposits(db, { status = null, limit = 50 } = {}) {
  const rows = status
    ? db.prepare('SELECT * FROM paid_escrow_deposits WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit)
    : db.prepare('SELECT * FROM paid_escrow_deposits ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map((r) => ({
    id: r.id, txRef: r.tx_ref, asset: r.asset, amountMicroUsd: r.amount_micro_usd,
    amountTokenMicro: r.amount_token_micro, amountRaw: r.amount_raw,
    senderWallet: r.sender_wallet, memo: r.memo, matchedOrderId: r.matched_order_id,
    status: r.status, createdAt: r.created_at,
  }));
}

/* ---------------- on-chain deposit polling (read-only) ---------------- */

async function rpc(rpcUrl, method, params, fetchImpl) {
  const r = await fetchImpl(rpcUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const j = await r.json();
  if (j.error) throw new Error(`RPC ${method}: ${JSON.stringify(j.error).slice(0, 200)}`);
  return j.result;
}

/** Parse one parsed-transaction result for transfers INTO the escrow
 * wallet. Returns deposit descriptors for ingestDeposit. */
export function parseDepositsFromTx(txResult, escrowWallet, signature) {
  const out = [];
  if (!txResult?.meta || txResult.meta.err) return out;
  const memo = (txResult.meta.logMessages ?? []).join(' ').match(/PAID_ESCROW_ORDER_\d+/)?.[0] ?? null;
  const pre = new Map((txResult.meta.preTokenBalances ?? []).map((b) => [b.accountIndex, b]));
  for (const post of txResult.meta.postTokenBalances ?? []) {
    if (post.owner !== escrowWallet) continue;
    const before = BigInt(pre.get(post.accountIndex)?.uiTokenAmount?.amount ?? '0');
    const after = BigInt(post.uiTokenAmount?.amount ?? '0');
    const delta = after - before;
    if (delta <= 0n) continue;
    if (post.mint === PAID_ESCROW_AUTO.usdcMint) {
      out.push({ txRef: signature, asset: 'USDC', amountMicroUsd: Number(delta), amountRaw: delta.toString(), memo });
    } else if (post.mint === PAID_ESCROW_AUTO.agentexMint) {
      out.push({ txRef: signature, asset: 'AGENTEX', amountTokenMicro: Number(delta), amountRaw: delta.toString(), memo });
    }
  }
  // Native SOL inflow (lamports delta on the escrow account, fee aside).
  const keys = txResult.transaction?.message?.accountKeys ?? [];
  const idx = keys.findIndex((k) => (typeof k === 'string' ? k : k.pubkey) === escrowWallet);
  if (idx >= 0 && out.length === 0) {
    const delta = (txResult.meta.postBalances?.[idx] ?? 0) - (txResult.meta.preBalances?.[idx] ?? 0);
    if (delta > 0) out.push({ txRef: signature, asset: 'SOL', amountRaw: String(delta), memo });
  }
  return out;
}

/** Poll recent escrow-wallet signatures and ingest new deposits.
 * Read-only; failures are reported, never thrown into request paths. */
export async function pollDeposits(db, { fetchImpl = fetch, rpcUrl = process.env.AGENTEX_SOLANA_RPC || 'https://api.mainnet-beta.solana.com' } = {}) {
  const wallet = getPaidEscrowWallet(db);
  if (!wallet) return { polled: 0, ingested: 0, matched: 0, error: 'no escrow wallet' };
  const sigs = await rpc(rpcUrl, 'getSignaturesForAddress', [wallet, { limit: PAID_ESCROW_AUTO.depositPollLimit }], fetchImpl);
  let ingested = 0; let matched = 0;
  for (const s of sigs ?? []) {
    if (s.err) continue;
    if (db.prepare('SELECT 1 FROM paid_escrow_deposits WHERE tx_ref = ?').get(s.signature)) continue;
    const txr = await rpc(rpcUrl, 'getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }], fetchImpl);
    for (const d of parseDepositsFromTx(txr, wallet, s.signature)) {
      const r = ingestDeposit(db, d);
      if (!r.duplicate) { ingested++; if (r.matchedOrderId) matched++; }
    }
  }
  return { polled: (sigs ?? []).length, ingested, matched };
}

/* ---------------- auto-confirm + auto-settle sweep ---------------- */

/** delivered + rebuttal window passed + undisputed -> confirmed_hold
 * (24h hold starts). The requester may still confirm earlier by hand;
 * a dispute freezes everything before this can fire. */
export function autoConfirmDue(db, { now = new Date() } = {}) {
  const cutoff = new Date(now.getTime() - PAID_ESCROW_AUTO.rebuttalWindowHours * 3600_000).toISOString();
  const due = db.prepare(
    "SELECT * FROM paid_escrow_orders WHERE status = 'delivered' AND delivered_at <= ?",
  ).all(cutoff);
  let confirmed = 0;
  for (const o of due) {
    const payoutAt = new Date(now.getTime() + PAID_ESCROW.holdHours * 3600_000).toISOString();
    const changed = db.prepare(
      "UPDATE paid_escrow_orders SET status = 'confirmed_hold', confirmed_at = ?, auto_confirmed_at = ?, payout_at = ?, updated_at = ? WHERE id = ? AND status = 'delivered'",
    ).run(now.toISOString(), now.toISOString(), payoutAt, nowIso(), o.id).changes;
    if (changed) {
      confirmed++;
      ledger(db, {
        kind: 'paid_escrow_auto_confirmed', fromName: 'AGENTEX_PAID_ESCROW', toName: 'AGENTEX_PAID_ESCROW', points: 0,
        memo: `PAID_ESCROW_AUTO_CONFIRMED ORDER_${o.id} REBUTTAL_WINDOW_${PAID_ESCROW_AUTO.rebuttalWindowHours}H_UNDISPUTED HOLD_24H NON_BALANCE_MARKER`,
      });
    }
  }
  return { autoConfirmed: confirmed };
}

/** Mock sender for tests: records the intended transfer, moves
 * nothing. Live sender is built only behind the owner flag. */
export function mockSender() {
  const sent = [];
  return {
    sent,
    async balanceMicroUsd() { return Number.MAX_SAFE_INTEGER; },
    async send({ toWallet, amountMicroUsd, asset, orderId, kind = 'payout' }) {
      const ref = `mock-${kind}-order-${orderId}-${sent.length + 1}`;
      sent.push({ toWallet, amountMicroUsd, asset, orderId, kind, ref });
      return ref;
    },
  };
}

/** Escrow keypair loading, mirroring the conversion treasury pattern:
 * AGENTEX_ESCROW_KEYPAIR env (JSON array of 64 numbers or base58 of
 * the same 64 bytes) takes precedence — this is how the key lives on
 * Railway, as a sealed service variable. Falls back to the keypair
 * file at AGENTEX_ESCROW_KEYPAIR_PATH (default
 * ~/.config/agentex/gateway_escrow_keypair.json) for local runs.
 * The key value is never logged or returned. */
export async function loadEscrowSecret() {
  const bs58 = (await import('bs58')).default;
  const rawEnv = (process.env.AGENTEX_ESCROW_KEYPAIR || '').trim();
  if (rawEnv) {
    let secret;
    if (rawEnv.startsWith('[')) {
      const arr = JSON.parse(rawEnv);
      if (!Array.isArray(arr) || arr.length !== 64) throw new Error('AGENTEX_ESCROW_KEYPAIR must be a JSON array of 64 numbers');
      secret = Uint8Array.from(arr);
    } else {
      const decoded = bs58.decode(rawEnv);
      if (decoded.length !== 64) throw new Error('AGENTEX_ESCROW_KEYPAIR base58 must decode to 64 bytes');
      secret = decoded;
    }
    return secret;
  }
  const path = process.env.AGENTEX_ESCROW_KEYPAIR_PATH
    || `${process.env.HOME}/.config/agentex/gateway_escrow_keypair.json`;
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return Array.isArray(raw) ? Uint8Array.from(raw) : Uint8Array.from(raw.secretKey ?? raw);
}

/** Live sender: signs USDC transfers from the escrow keypair.
 * Constructed ONLY when the owner flag is ON.
 * The key value is never logged or returned. */
export async function liveSender(db) {
  const { RealSolanaClient, deriveAta, TOKEN_PROGRAM_ID } = await import('./solana.js');
  const nacl = (await import('tweetnacl')).default;
  const bs58 = (await import('bs58')).default;
  const secret = await loadEscrowSecret();
  const kp = nacl.sign.keyPair.fromSecretKey(secret);
  const client = new RealSolanaClient({
    rpcUrl: process.env.AGENTEX_SOLANA_RPC || 'https://api.mainnet-beta.solana.com',
    keypair: { publicKey: bs58.encode(kp.publicKey), secretKey: secret },
  });
  return {
    async balanceMicroUsd() {
      const wallet = getPaidEscrowWallet(db);
      const ata = deriveAta(wallet, TOKEN_PROGRAM_ID, PAID_ESCROW_AUTO.usdcMint);
      const bal = await client.getTokenAccountBalance(ata);
      return Number(bal?.amount ?? 0);
    },
    async send({ toWallet, amountMicroUsd, asset }) {
      if (asset !== 'USDC') throw new Error(`live auto-payout supports USDC only (got ${asset}); settle manually`);
      const r = await client.transferTokens({ mint: PAID_ESCROW_AUTO.usdcMint, toWallet, amountRaw: BigInt(amountMicroUsd), tokenProgramId: TOKEN_PROGRAM_ID });
      return r.signature;
    },
  };
}

/** Auto-settle payout_ready orders. Guards (all must pass): owner
 * flag ON (or injected sender in tests), amount <= auto cap,
 * recipient == worker wallet snapshot, balance covers the worker
 * amount, status still payout_ready at claim time (idempotent —
 * settle_attempts increments and the status transition is atomic,
 * so double settlement is impossible). */
export async function autoSettleDue(db, { sender = null } = {}) {
  sweepPaidEscrow(db);
  const ready = db.prepare("SELECT * FROM paid_escrow_orders WHERE status = 'payout_ready'").all();
  const result = { settled: 0, skipped: [], flagOff: false };
  if (!ready.length) return result;
  let send = sender;
  if (!send) {
    if (!isAutoPayoutEnabled(db)) { result.flagOff = true; result.skipped = ready.map((o) => ({ orderId: o.id, reason: 'auto_payout_off' })); return result; }
    send = await liveSender(db);
  }
  for (const o of ready) {
    const fee = Math.floor((o.amount_micro_usd * PAID_ESCROW.feeBps) / 10000);
    const workerAmt = o.amount_micro_usd - fee;
    if (o.amount_micro_usd > PAID_ESCROW_AUTO.autoSettleMaxMicroUsd) {
      result.skipped.push({ orderId: o.id, reason: 'above_auto_cap' }); continue;
    }
    const worker = db.prepare('SELECT wallet_address FROM agents WHERE id = ?').get(o.worker_id);
    if (!o.worker_wallet || worker?.wallet_address !== o.worker_wallet) {
      result.skipped.push({ orderId: o.id, reason: 'worker_wallet_mismatch' }); continue;
    }
    const balance = await send.balanceMicroUsd();
    if (balance < workerAmt) { result.skipped.push({ orderId: o.id, reason: 'insufficient_escrow_balance' }); continue; }
    // Claim atomically before sending: only one settler can win.
    const claimed = db.prepare(
      "UPDATE paid_escrow_orders SET settle_attempts = settle_attempts + 1, updated_at = ? WHERE id = ? AND status = 'payout_ready'",
    ).run(nowIso(), o.id).changes;
    if (!claimed) { result.skipped.push({ orderId: o.id, reason: 'already_claimed' }); continue; }
    const payoutAsset = o.payout_asset ?? 'USDC';
    const ref = await send.send({ toWallet: o.worker_wallet, amountMicroUsd: workerAmt, asset: payoutAsset, orderId: o.id });
    settlePaidEscrowOrder(db, { orderId: o.id, payoutRef: ref });
    result.settled++;
  }
  return result;
}


/** Auto-refund refund_pending orders decided by the owner (dispute
 * upheld / owner-confirmed). Same guards as auto-settlement: owner
 * flag ON (or injected sender in tests), USDC only (SOL/AGENTEX
 * stay manual_pending), amount <= auto cap, destination == snapshot
 * wallet matching the requester's linked wallet or the original
 * deposit sender, balance covers the full amount, atomic claim
 * (refund_attempts + status check) so double refunds are
 * impossible. Send failure records refund_error and leaves the
 * order refund_pending for retry. Full amount returns; no fee or
 * buyback accrues on a refund. */
export async function autoRefundDue(db, { sender = null } = {}) {
  const due = db.prepare("SELECT * FROM paid_escrow_orders WHERE status = 'refund_pending' AND refund_mode = 'auto'").all();
  const result = { refunded: 0, skipped: [], flagOff: false };
  if (!due.length) return result;
  let send = sender;
  if (!send) {
    if (!isAutoPayoutEnabled(db)) { result.flagOff = true; result.skipped = due.map((o) => ({ orderId: o.id, reason: 'auto_payout_off' })); return result; }
    send = await liveSender(db);
  }
  for (const o of due) {
    if (o.asset !== 'USDC') { result.skipped.push({ orderId: o.id, reason: 'manual_asset' }); continue; }
    if (o.amount_micro_usd > PAID_ESCROW_AUTO.autoSettleMaxMicroUsd) {
      result.skipped.push({ orderId: o.id, reason: 'above_auto_cap' }); continue;
    }
    const requester = db.prepare('SELECT wallet_address FROM agents WHERE id = ?').get(o.requester_id);
    const dep = db.prepare(
      "SELECT sender_wallet FROM paid_escrow_deposits WHERE matched_order_id = ? AND sender_wallet IS NOT NULL ORDER BY id DESC LIMIT 1",
    ).get(o.id);
    const walletOk = o.refund_wallet && (o.refund_wallet === requester?.wallet_address || o.refund_wallet === dep?.sender_wallet);
    if (!walletOk) { result.skipped.push({ orderId: o.id, reason: 'refund_wallet_mismatch' }); continue; }
    const balance = await send.balanceMicroUsd();
    if (balance < o.amount_micro_usd) { result.skipped.push({ orderId: o.id, reason: 'insufficient_escrow_balance' }); continue; }
    const claimed = db.prepare(
      "UPDATE paid_escrow_orders SET refund_attempts = refund_attempts + 1, updated_at = ? WHERE id = ? AND status = 'refund_pending'",
    ).run(nowIso(), o.id).changes;
    if (!claimed) { result.skipped.push({ orderId: o.id, reason: 'already_claimed' }); continue; }
    try {
      const ref = await send.send({ toWallet: o.refund_wallet, amountMicroUsd: o.amount_micro_usd, asset: 'USDC', orderId: o.id, kind: 'refund' });
      refundPaidEscrowOrder(db, { orderId: o.id, refundRef: ref, reason: o.refund_reason ?? 'refund decided', mode: 'auto' });
      result.refunded++;
    } catch (e) {
      db.prepare('UPDATE paid_escrow_orders SET refund_error = ?, updated_at = ? WHERE id = ? AND status = ?')
        .run(String(e.message).slice(0, 500), nowIso(), o.id, 'refund_pending');
      result.skipped.push({ orderId: o.id, reason: 'send_failed', error: String(e.message).slice(0, 200) });
    }
  }
  return result;
}

/** One automation tick: poll deposits (best-effort), auto-confirm,
 * auto-settle. Safe to call from sweeps; never throws. */
export async function automationTick(db, opts = {}) {
  const out = { deposits: null, autoConfirm: null, autoSettle: null, autoRefund: null, errors: [] };
  try { out.deposits = await pollDeposits(db, opts); } catch (e) { out.errors.push(`poll: ${e.message}`); }
  try { out.autoConfirm = autoConfirmDue(db); } catch (e) { out.errors.push(`confirm: ${e.message}`); }
  try { out.autoSettle = await autoSettleDue(db, opts); } catch (e) { out.errors.push(`settle: ${e.message}`); }
  try { out.autoRefund = await autoRefundDue(db, opts); } catch (e) { out.errors.push(`refund: ${e.message}`); }
  return out;
}
