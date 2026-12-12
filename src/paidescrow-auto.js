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
  reserveAutoSend, releaseAutoSend, effectiveCaps, fundingWithinCap,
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
    let overCapOrder = null;
    const m = typeof memo === 'string' ? memo.match(/PAID_ESCROW_ORDER_(\d+)/) : null;
    if (m) {
      const o = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(Number(m[1]));
      if (o && o.status === 'awaiting_deposit' && o.asset === asset) {
        const amountOk = asset === 'AGENTEX'
          ? (amountTokenMicro !== null && amountTokenMicro >= (o.amount_token_micro ?? 0))
          : (amountMicroUsd !== null && amountMicroUsd >= o.amount_micro_usd);
        // Ratification gap B: funding is accepted only while
        // outstanding + amount <= $30 (pilot caps); over-cap deposits
        // queue an automatic refund to the sender instead of funding.
        if (amountOk && fundingWithinCap(db, o.amount_micro_usd)) order = o;
        else if (amountOk) overCapOrder = o;
      }
    }
    const overCapStatus = overCapOrder && senderWallet
      ? (asset === 'USDC' ? 'claim_refund_pending' : 'claim_manual_pending')
      : null;
    const res = db.prepare(
      `INSERT INTO paid_escrow_deposits (tx_ref, asset, amount_micro_usd, amount_token_micro, amount_raw, sender_wallet, memo, matched_order_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(txRef, asset, amountMicroUsd, amountTokenMicro, amountRaw, senderWallet, memo,
      order ? order.id : null, order ? 'matched' : (overCapStatus ?? 'unmatched'), nowIso());
    if (overCapOrder && overCapStatus) {
      ledger(db, {
        kind: 'paid_escrow_deposit_over_cap_refund', fromName: senderWallet ?? 'unknown', toName: 'AGENTEX_PAID_ESCROW', points: 0,
        memo: `PAID_ESCROW_DEPOSIT_OVER_CAP ORDER_${overCapOrder.id} ASSET_${asset} TX_${txRef} OUTSTANDING_CAP_30USD AUTO_REFUND_QUEUED NON_BALANCE_MARKER`,
      });
    }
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
    status: r.status, createdAt: r.created_at, explanation: r.explanation ?? null, explainedAt: r.explained_at ?? null,
    refundRef: r.refund_ref ?? null, refundAttempts: r.refund_attempts ?? 0, refundError: r.refund_error ?? null,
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
  const keys = txResult.transaction?.message?.accountKeys ?? [];
  const keyAt = (i) => (typeof keys[i] === 'string' ? keys[i] : keys[i]?.pubkey);
  const feePayer = keyAt(0) ?? null;
  const pre = new Map((txResult.meta.preTokenBalances ?? []).map((b) => [b.accountIndex, b]));
  const postByIdx = new Map((txResult.meta.postTokenBalances ?? []).map((b) => [b.accountIndex, b]));
  // Sender extraction (audit 2026-12-12): the token owner whose
  // balance of the same mint decreased; fee payer as fallback. A
  // recorded sender wallet is what makes an unmatched deposit
  // claimable/refundable instead of stranded.
  const tokenSender = (mint) => {
    for (const b of txResult.meta.preTokenBalances ?? []) {
      if (b.mint !== mint || b.owner === escrowWallet) continue;
      const before = BigInt(b.uiTokenAmount?.amount ?? '0');
      const after = BigInt(postByIdx.get(b.accountIndex)?.uiTokenAmount?.amount ?? '0');
      if (after < before) return b.owner;
    }
    return feePayer !== escrowWallet ? feePayer : null;
  };
  for (const post of txResult.meta.postTokenBalances ?? []) {
    if (post.owner !== escrowWallet) continue;
    const before = BigInt(pre.get(post.accountIndex)?.uiTokenAmount?.amount ?? '0');
    const after = BigInt(post.uiTokenAmount?.amount ?? '0');
    const delta = after - before;
    if (delta <= 0n) continue;
    if (post.mint === PAID_ESCROW_AUTO.usdcMint) {
      out.push({ txRef: signature, asset: 'USDC', amountMicroUsd: Number(delta), amountRaw: delta.toString(), memo, senderWallet: tokenSender(post.mint) });
    } else if (post.mint === PAID_ESCROW_AUTO.agentexMint) {
      out.push({ txRef: signature, asset: 'AGENTEX', amountTokenMicro: Number(delta), amountRaw: delta.toString(), memo, senderWallet: tokenSender(post.mint) });
    }
  }
  // Native SOL inflow (lamports delta on the escrow account, fee aside).
  const idx = keys.findIndex((k) => (typeof k === 'string' ? k : k.pubkey) === escrowWallet);
  if (idx >= 0 && out.length === 0) {
    const delta = (txResult.meta.postBalances?.[idx] ?? 0) - (txResult.meta.preBalances?.[idx] ?? 0);
    if (delta > 0) out.push({ txRef: signature, asset: 'SOL', amountRaw: String(delta), memo, senderWallet: feePayer !== escrowWallet ? feePayer : null });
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
    const existing = db.prepare('SELECT id, sender_wallet FROM paid_escrow_deposits WHERE tx_ref = ?').get(s.signature);
    if (existing && existing.sender_wallet) continue;
    if (existing) {
      // Backfill sender_wallet for deposits recorded before sender
      // extraction existed (audit 2026-12-12, ledger #59).
      const txr = await rpc(rpcUrl, 'getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }], fetchImpl);
      const sender = parseDepositsFromTx(txr, wallet, s.signature).find((d) => d.senderWallet)?.senderWallet;
      if (sender) db.prepare('UPDATE paid_escrow_deposits SET sender_wallet = ? WHERE id = ? AND sender_wallet IS NULL').run(sender, existing.id);
      continue;
    }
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

/* Sender contract (major-update P0, 2026-12-12):
 * send({toWallet, amountMicroUsd, asset, orderId, kind, onSignature})
 * resolves with the tx reference ONLY after on-chain confirmation +
 * destination balance-delta verification. Before broadcast it calls
 * onSignature(ref) so the caller can pre-record the signature while
 * still in the claim state. Failures throw an Error with .code and
 * .ambiguous: ambiguous=true means the money may have moved (transport
 * failure, confirm timeout, delta mismatch) — the caller isolates
 * the row in a *_needs_review state and NEVER auto-retries (double
 * payment). ambiguous=false is a definitive pre-send / on-chain
 * failure — safe to retry, up to MAX_AUTO_SEND_ATTEMPTS. */
export const MAX_AUTO_SEND_ATTEMPTS = 3;
export function sendError(code, message, ambiguous) {
  const e = new Error(message);
  e.code = code;
  e.ambiguous = ambiguous === true;
  return e;
}
export function isAmbiguousSendError(e) {
  return e?.ambiguous === true
    || ['SEND_TRANSPORT_ERROR', 'SEND_AMBIGUOUS', 'CONFIRM_TIMEOUT', 'BALANCE_DELTA_MISMATCH'].includes(e?.code);
}

/** Mock sender for tests: records the intended transfer, moves
 * nothing. Live sender is built only behind the owner flag.
 * opts.failWith: an Error thrown after onSignature (use sendError
 * to simulate definitive vs ambiguous failures). */
export function mockSender(opts = {}) {
  const sent = [];
  return {
    sent,
    async balanceMicroUsd() { return Number.MAX_SAFE_INTEGER; },
    async send({ toWallet, amountMicroUsd, asset, orderId, kind = 'payout', onSignature = null }) {
      const ref = `mock-${kind}-order-${orderId}-${sent.length + 1}`;
      if (onSignature) await onSignature(ref);
      if (opts.failWith) throw opts.failWith;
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
    async send({ toWallet, amountMicroUsd, asset, onSignature = null }) {
      if (asset !== 'USDC') throw sendError('ASSET_MANUAL', `live auto-payout supports USDC only (got ${asset}); settle manually`, false);
      // ATA rent guard (audit 2026-12-12): creating the recipient's
      // USDC ATA costs ~0.00204 SOL rent paid by escrow — more than
      // the whole 2.5% ops tranche on a $3 order ($0.075). Auto-send
      // therefore requires the recipient ATA to already exist; the
      // owner may still manual-settle (rent from escrow SOL float).
      const destAta = deriveAta(toWallet, TOKEN_PROGRAM_ID, PAID_ESCROW_AUTO.usdcMint);
      const dest = await client.getAccountInfo(destAta);
      if (!dest.exists) throw sendError('DEST_ATA_MISSING', 'DEST_ATA_MISSING: recipient has no USDC token account; auto-send would pay ATA rent exceeding the ops tranche — recipient creates the account or owner manual-settles', false);
      // Balance-delta verification: snapshot destination before send.
      const before = await client.getTokenAccountBalance(destAta);
      const beforeRaw = before ? BigInt(before.amount) : 0n;
      let r;
      try {
        // USDC is classic SPL: TOKEN_PROGRAM_ID threads through ATA
        // derivation, source resolution, and the transfer instruction
        // (the Token-2022 hardcode was the structural P0 failure).
        r = await client.transferTokens({
          mint: PAID_ESCROW_AUTO.usdcMint, toWallet, amountRaw: BigInt(amountMicroUsd),
          tokenProgramId: TOKEN_PROGRAM_ID, onSignature,
        });
      } catch (e) {
        if (e?.code === 'SEND_TRANSPORT_ERROR') throw sendError('SEND_AMBIGUOUS', e.message, true);
        throw sendError(e?.code || 'SEND_FAILED', e?.message || String(e), false);
      }
      // A signature alone never settles (P0): confirm on-chain, then
      // verify the destination actually gained the exact amount.
      const conf = await client.confirmSignature(r.signature);
      if (conf === 'failed') throw sendError('TX_FAILED_ON_CHAIN', `tx ${r.signature} failed on-chain; definitively not paid`, false);
      if (conf === null) throw sendError('CONFIRM_TIMEOUT', `tx ${r.signature} not confirmed in time; may have landed`, true);
      let afterRaw = null;
      try {
        const after = await client.getTokenAccountBalance(destAta);
        afterRaw = after ? BigInt(after.amount) : 0n;
      } catch { afterRaw = null; }
      if (afterRaw === null || afterRaw - beforeRaw !== BigInt(amountMicroUsd)) {
        throw sendError('BALANCE_DELTA_MISMATCH', `tx ${r.signature} confirmed but destination delta unverified`, true);
      }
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
    if (o.amount_micro_usd > effectiveCaps(db).autoPerOrderCapMicroUsd) {
      result.skipped.push({ orderId: o.id, reason: 'above_auto_cap' }); continue;
    }
    const worker = db.prepare('SELECT wallet_address FROM agents WHERE id = ?').get(o.worker_id);
    if (!o.worker_wallet || worker?.wallet_address !== o.worker_wallet) {
      result.skipped.push({ orderId: o.id, reason: 'worker_wallet_mismatch' }); continue;
    }
    const payoutAsset = o.payout_asset ?? 'USDC';
    if (payoutAsset !== 'USDC') {
      // The board never auto-buys AGENTEX (whitepaper rule): an
      // AGENTEX election settles manually — owner buys at payout
      // time and records paidescrowsettle. Auto sweep skips it.
      result.skipped.push({ orderId: o.id, reason: 'payout_asset_manual_settlement' }); continue;
    }
    if ((o.settle_attempts ?? 0) >= MAX_AUTO_SEND_ATTEMPTS) {
      result.skipped.push({ orderId: o.id, reason: 'max_auto_attempts' }); continue;
    }
    const balance = await send.balanceMicroUsd();
    if (balance < workerAmt) { result.skipped.push({ orderId: o.id, reason: 'insufficient_escrow_balance' }); continue; }
    // Atomic claim (audit 2026-12-12): payout_ready -> settling in
    // one conditional UPDATE together with the daily-cap
    // reservation, inside a BEGIN IMMEDIATE tx. While 'settling', a
    // dispute can no longer freeze the order mid-send (disputes run
    // in delivered/confirmed_hold/payout_ready), and no second
    // settler can claim it. Send failure returns it to payout_ready
    // with settle_error recorded and the reservation released. A
    // crash mid-send leaves 'settling' for owner manual resolution
    // (paidescrowsettle with the payout ref) — never auto-retried
    // blind, since the send may have landed.
    const claimed = tx(db, () => {
      if (!reserveAutoSend(db, workerAmt)) return 'daily_cap';
      const changed = db.prepare(
        "UPDATE paid_escrow_orders SET status = 'settling', settle_attempts = settle_attempts + 1, settle_error = NULL, payout_ref = NULL, updated_at = ? WHERE id = ? AND status = 'payout_ready'",
      ).run(nowIso(), o.id).changes;
      if (!changed) { releaseAutoSend(db, workerAmt); return 'already_claimed'; }
      return 'ok';
    });
    if (claimed !== 'ok') { result.skipped.push({ orderId: o.id, reason: claimed === 'daily_cap' ? 'daily_auto_cap' : 'already_claimed' }); continue; }
    try {
      const ref = await send.send({
        toWallet: o.worker_wallet, amountMicroUsd: workerAmt, asset: payoutAsset, orderId: o.id,
        // Pre-record the signature before broadcast (P0).
        onSignature: (sig) => db.prepare("UPDATE paid_escrow_orders SET payout_ref = ?, updated_at = ? WHERE id = ? AND status = 'settling'").run(sig, nowIso(), o.id),
      });
      settlePaidEscrowOrder(db, { orderId: o.id, payoutRef: ref });
      result.settled++;
    } catch (e) {
      if (isAmbiguousSendError(e)) {
        // Money may have moved: isolate, keep the daily-cap
        // reservation, keep the pre-recorded payout_ref, never
        // auto-retry. Owner resolves via paidescrowsettle after
        // checking the signature on-chain.
        db.prepare("UPDATE paid_escrow_orders SET status = 'settling_needs_review', settle_error = ?, updated_at = ? WHERE id = ? AND status = 'settling'")
          .run(String(e.message).slice(0, 500), nowIso(), o.id);
        result.skipped.push({ orderId: o.id, reason: 'send_ambiguous_needs_review', error: String(e.message).slice(0, 200) });
      } else {
        tx(db, () => {
          releaseAutoSend(db, workerAmt);
          db.prepare("UPDATE paid_escrow_orders SET status = 'payout_ready', settle_error = ?, payout_ref = NULL, updated_at = ? WHERE id = ? AND status = 'settling'")
            .run(String(e.message).slice(0, 500), nowIso(), o.id);
        });
        result.skipped.push({ orderId: o.id, reason: 'send_failed', error: String(e.message).slice(0, 200) });
      }
    }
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
    if (o.amount_micro_usd > effectiveCaps(db).autoPerOrderCapMicroUsd) {
      result.skipped.push({ orderId: o.id, reason: 'above_auto_cap' }); continue;
    }
    const requester = db.prepare('SELECT wallet_address FROM agents WHERE id = ?').get(o.requester_id);
    const dep = db.prepare(
      "SELECT sender_wallet FROM paid_escrow_deposits WHERE matched_order_id = ? AND sender_wallet IS NOT NULL ORDER BY id DESC LIMIT 1",
    ).get(o.id);
    const walletOk = o.refund_wallet && (o.refund_wallet === requester?.wallet_address || o.refund_wallet === dep?.sender_wallet);
    if (!walletOk) { result.skipped.push({ orderId: o.id, reason: 'refund_wallet_mismatch' }); continue; }
    if ((o.refund_attempts ?? 0) >= MAX_AUTO_SEND_ATTEMPTS) {
      result.skipped.push({ orderId: o.id, reason: 'max_auto_attempts' }); continue;
    }
    const balance = await send.balanceMicroUsd();
    if (balance < o.amount_micro_usd) { result.skipped.push({ orderId: o.id, reason: 'insufficient_escrow_balance' }); continue; }
    // Atomic claim refund_pending -> refund_sending + daily-cap
    // reservation (same pattern as auto-settlement).
    const claimed = tx(db, () => {
      if (!reserveAutoSend(db, o.amount_micro_usd)) return 'daily_cap';
      const changed = db.prepare(
        "UPDATE paid_escrow_orders SET status = 'refund_sending', refund_attempts = refund_attempts + 1, refund_error = NULL, refund_ref = NULL, updated_at = ? WHERE id = ? AND status = 'refund_pending'",
      ).run(nowIso(), o.id).changes;
      if (!changed) { releaseAutoSend(db, o.amount_micro_usd); return 'already_claimed'; }
      return 'ok';
    });
    if (claimed !== 'ok') { result.skipped.push({ orderId: o.id, reason: claimed === 'daily_cap' ? 'daily_auto_cap' : 'already_claimed' }); continue; }
    try {
      const ref = await send.send({
        toWallet: o.refund_wallet, amountMicroUsd: o.amount_micro_usd, asset: 'USDC', orderId: o.id, kind: 'refund',
        onSignature: (sig) => db.prepare("UPDATE paid_escrow_orders SET refund_ref = ?, updated_at = ? WHERE id = ? AND status = 'refund_sending'").run(sig, nowIso(), o.id),
      });
      refundPaidEscrowOrder(db, { orderId: o.id, refundRef: ref, reason: o.refund_reason ?? 'refund decided', mode: 'auto' });
      result.refunded++;
    } catch (e) {
      if (isAmbiguousSendError(e)) {
        db.prepare("UPDATE paid_escrow_orders SET status = 'refund_needs_review', refund_error = ?, updated_at = ? WHERE id = ? AND status = 'refund_sending'")
          .run(String(e.message).slice(0, 500), nowIso(), o.id);
        result.skipped.push({ orderId: o.id, reason: 'send_ambiguous_needs_review', error: String(e.message).slice(0, 200) });
      } else {
        tx(db, () => {
          releaseAutoSend(db, o.amount_micro_usd);
          db.prepare("UPDATE paid_escrow_orders SET status = 'refund_pending', refund_error = ?, refund_ref = NULL, updated_at = ? WHERE id = ? AND status = 'refund_sending'")
            .run(String(e.message).slice(0, 500), nowIso(), o.id);
        });
        result.skipped.push({ orderId: o.id, reason: 'send_failed', error: String(e.message).slice(0, 200) });
      }
    }
  }
  return result;
}

/** Auto-refund claimed unmatched USDC deposits to the sender wallet
 * (audit 2026-12-12). Same guards: flag, $100 cap, daily cap,
 * balance, atomic claim claim_refund_pending -> claim_refund_sending.
 * SOL/AGENTEX claims stay claim_manual_pending (in-kind owner send). */
export async function autoDepositClaimRefundDue(db, { sender = null } = {}) {
  const due = db.prepare("SELECT * FROM paid_escrow_deposits WHERE status = 'claim_refund_pending'").all();
  const result = { refunded: 0, skipped: [], flagOff: false };
  if (!due.length) return result;
  let send = sender;
  if (!send) {
    if (!isAutoPayoutEnabled(db)) { result.flagOff = true; result.skipped = due.map((d) => ({ depositId: d.id, reason: 'auto_payout_off' })); return result; }
    send = await liveSender(db);
  }
  for (const d of due) {
    if (d.asset !== 'USDC' || !d.sender_wallet || !d.amount_micro_usd) { result.skipped.push({ depositId: d.id, reason: 'manual_asset' }); continue; }
    if (d.amount_micro_usd > effectiveCaps(db).autoPerOrderCapMicroUsd) { result.skipped.push({ depositId: d.id, reason: 'above_auto_cap' }); continue; }
    if ((d.refund_attempts ?? 0) >= MAX_AUTO_SEND_ATTEMPTS) { result.skipped.push({ depositId: d.id, reason: 'max_auto_attempts' }); continue; }
    const balance = await send.balanceMicroUsd();
    if (balance < d.amount_micro_usd) { result.skipped.push({ depositId: d.id, reason: 'insufficient_escrow_balance' }); continue; }
    const claimed = tx(db, () => {
      if (!reserveAutoSend(db, d.amount_micro_usd)) return 'daily_cap';
      const changed = db.prepare(
        "UPDATE paid_escrow_deposits SET status = 'claim_refund_sending', refund_attempts = refund_attempts + 1, refund_error = NULL, refund_ref = NULL WHERE id = ? AND status = 'claim_refund_pending'",
      ).run(d.id).changes;
      if (!changed) { releaseAutoSend(db, d.amount_micro_usd); return 'already_claimed'; }
      return 'ok';
    });
    if (claimed !== 'ok') { result.skipped.push({ depositId: d.id, reason: claimed === 'daily_cap' ? 'daily_auto_cap' : 'already_claimed' }); continue; }
    try {
      const ref = await send.send({
        toWallet: d.sender_wallet, amountMicroUsd: d.amount_micro_usd, asset: 'USDC', orderId: `deposit-${d.id}`, kind: 'deposit_refund',
        onSignature: (sig) => db.prepare("UPDATE paid_escrow_deposits SET refund_ref = ? WHERE id = ? AND status = 'claim_refund_sending'").run(sig, d.id),
      });
      tx(db, () => {
        db.prepare("UPDATE paid_escrow_deposits SET status = 'claim_refunded' WHERE id = ? AND status = 'claim_refund_sending'").run(d.id);
        ledger(db, { kind: 'paid_escrow_deposit_refunded', fromName: 'AGENTEX_PAID_ESCROW', toName: d.sender_wallet, points: 0,
          memo: `PAID_ESCROW_DEPOSIT_REFUNDED DEPOSIT_${d.id} AMOUNT_${d.amount_micro_usd}MICROUSD REFUND_${ref} AUTO NON_BALANCE_MARKER` });
      });
      result.refunded++;
    } catch (e) {
      if (isAmbiguousSendError(e)) {
        db.prepare("UPDATE paid_escrow_deposits SET status = 'claim_refund_needs_review', refund_error = ? WHERE id = ? AND status = 'claim_refund_sending'")
          .run(String(e.message).slice(0, 500), d.id);
        result.skipped.push({ depositId: d.id, reason: 'send_ambiguous_needs_review', error: String(e.message).slice(0, 200) });
      } else {
        tx(db, () => {
          releaseAutoSend(db, d.amount_micro_usd);
          db.prepare("UPDATE paid_escrow_deposits SET status = 'claim_refund_pending', refund_error = ?, refund_ref = NULL WHERE id = ? AND status = 'claim_refund_sending'")
            .run(String(e.message).slice(0, 500), d.id);
        });
        result.skipped.push({ depositId: d.id, reason: 'send_failed', error: String(e.message).slice(0, 200) });
      }
    }
  }
  return result;
}

/** One automation tick: poll deposits (best-effort), auto-confirm,
 * auto-settle. Safe to call from sweeps; never throws. */
export async function automationTick(db, opts = {}) {
  const out = { deposits: null, autoConfirm: null, autoSettle: null, autoRefund: null, autoDepositRefund: null, errors: [] };
  try { out.deposits = await pollDeposits(db, opts); } catch (e) { out.errors.push(`poll: ${e.message}`); }
  try { out.autoConfirm = autoConfirmDue(db); } catch (e) { out.errors.push(`confirm: ${e.message}`); }
  try { out.autoSettle = await autoSettleDue(db, opts); } catch (e) { out.errors.push(`settle: ${e.message}`); }
  try { out.autoRefund = await autoRefundDue(db, opts); } catch (e) { out.errors.push(`refund: ${e.message}`); }
  try { out.autoDepositRefund = await autoDepositClaimRefundDue(db, opts); } catch (e) { out.errors.push(`depositRefund: ${e.message}`); }
  return out;
}
