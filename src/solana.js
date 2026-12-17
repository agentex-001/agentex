// AGENTEX Solana client — Token-2022 transfer from the conversion treasury
// wallet to an agent's linked wallet. Pure JS on purpose: node:crypto
// (sha256), tweetnacl (Ed25519), bs58. No @solana/web3.js dependency, so
// the deploy stays tiny and every byte the server signs is auditable here.
//
// SECURITY: the treasury secret key is NEVER stored in the DB, logs, or
// code. It comes from the AGENTEX_TREASURY_KEYPAIR environment variable
// (JSON array of 64 numbers — Solana CLI id.json format — or a base58
// string of the same 64 bytes). Only the public address is ever logged.
//
// RPC: AGENTEX_SOLANA_RPC (default https://api.mainnet-beta.solana.com).
// Mock mode (TESTS ONLY): AGENTEX_RPC_MODE=mock AND AGENTEX_ALLOW_MOCK=1.
// The mock simulates the same interface in-memory; it can never move real
// tokens. Never set AGENTEX_ALLOW_MOCK=1 on a live deployment.
import { createHash } from 'node:crypto';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { CONVERSION } from './config.js';

// Token-2022 program. Verified against mainnet on 2026-12-11: this is
// the program that owns the AGENTEX mint (metadataPointer/tokenMetadata
// extensions). A near-miss value ending ...UvUuL1nJjQWjB8jKp was here
// before and does not exist on mainnet — it broke ATA derivation, the
// owner+mint lookup, and every transfer instruction.
export const TOKEN_2022_PROGRAM_ID = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const TOKEN_PROGRAM_ID = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'; // classic SPL (USDC)
export const ASSOCIATED_TOKEN_PROGRAM_ID = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
export const SYSTEM_PROGRAM_ID = '11111111111111111111111111111111';
export const SYSVAR_RENT_ID = 'SysvarRent111111111111111111111111111111111';

export class SolanaError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const sha256 = (buf) => createHash('sha256').update(buf).digest();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Ed25519 curve check (BigInt) — needed for PDA / ATA derivation.     */
/* A 32-byte value is a valid PDA seed-hash only when it is OFF the     */
/* curve. y is the little-endian field element (top bit cleared).       */
/* ------------------------------------------------------------------ */
const P = (1n << 255n) - 19n;
function modPow(base, exp, mod) {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}
function modInv(a, mod) {
  let [oldR, r] = [((a % mod) + mod) % mod, mod];
  let [oldS, s] = [1n, 0n];
  while (r !== 0n) {
    const q = oldR / r;
    [oldR, r] = [r, oldR - q * r];
    [oldS, s] = [s, oldS - q * s];
  }
  return ((oldS % mod) + mod) % mod;
}
const D = ((-121665n * modInv(121666n, P)) % P + P) % P;
export function isOnCurve(bytes32) {
  const b = Buffer.from(bytes32);
  const yBytes = Buffer.from(b);
  yBytes[31] &= 0x7f;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(yBytes[i]);
  if (y >= P) return false;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const x2 = (u * modInv(v, P)) % P;
  if (x2 === 0n) return true;
  return modPow(x2, (P - 1n) / 2n, P) === 1n;
}

export function findProgramAddress(seeds, programId) {
  const progBytes = bs58.decode(programId);
  for (let bump = 255; bump >= 0; bump--) {
    // Solana's PDA formula (Pubkey::find_program_address): the bump seed
    // is appended to the SEEDS, before the program id:
    //   sha256(seed1 || ... || bump || programId || "ProgramDerivedAddress")
    // The bump MUST come before the program id — hashing it after the
    // program id (the pre-v0.1.15 bug) yields a valid-looking but WRONG
    // PDA, which the on-chain Associated Token Program rejects with
    // InvalidSeeds and which made every real conversion fail.
    const buf = Buffer.concat([
      ...seeds.map((s) => Buffer.from(s)),
      Buffer.from([bump]),
      progBytes,
      Buffer.from('ProgramDerivedAddress', 'utf8'),
    ]);
    const hash = sha256(buf);
    if (!isOnCurve(hash)) return { address: bs58.encode(hash), bump };
  }
  throw new SolanaError('FIND_PROGRAM_ADDRESS_FAILED');
}

/** Associated token account for (owner, mint) under a token program. */
export function deriveAta(ownerBase58, tokenProgramId, mintBase58) {
  const { address } = findProgramAddress(
    [bs58.decode(ownerBase58), bs58.decode(tokenProgramId), bs58.decode(mintBase58)],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return address;
}

/* ------------------------------------------------------------------ */
/* Legacy transaction building (Solana message v0 without lookups).     */
/* ------------------------------------------------------------------ */
function shortvec(n) {
  const out = [];
  let v = n;
  do {
    let b = v & 0x7f;
    v >>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}
function u64le(n) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

export function compileMessage({ payer, instructions, blockhash }) {
  // Collect account metas; payer first.
  const metas = [];
  const seen = new Map();
  const add = (pubkey, isSigner, isWritable) => {
    const ex = seen.get(pubkey);
    if (ex) {
      ex.isSigner = ex.isSigner || isSigner;
      ex.isWritable = ex.isWritable || isWritable;
      return ex;
    }
    const m = { pubkey, isSigner, isWritable };
    seen.set(pubkey, m);
    metas.push(m);
    return m;
  };
  add(payer, true, true);
  for (const ix of instructions) {
    for (const k of ix.keys) add(k.pubkey, !!k.isSigner, !!k.isWritable);
  }
  // Program ids are readonly, non-signer accounts at the end.
  for (const ix of instructions) add(ix.programId, false, false);
  const signers = metas.filter((m) => m.isSigner);
  const nonSigners = metas.filter((m) => !m.isSigner);
  const byRW = (a, b) => (a.isWritable === b.isWritable ? 0 : a.isWritable ? -1 : 1);
  const ordered = [...signers.sort(byRW), ...nonSigners.sort(byRW)];
  const indexOf = new Map(ordered.map((m, i) => [m.pubkey, i]));
  const header = Buffer.from([
    signers.length,
    signers.filter((m) => !m.isWritable).length,
    nonSigners.filter((m) => !m.isWritable).length,
  ]);
  const keys = Buffer.concat([
    shortvec(ordered.length),
    ...ordered.map((m) => bs58.decode(m.pubkey)),
  ]);
  const bh = bs58.decode(blockhash);
  const ixBytes = Buffer.concat([
    shortvec(instructions.length),
    ...instructions.map((ix) =>
      Buffer.concat([
        Buffer.from([indexOf.get(ix.programId)]),
        Buffer.concat([shortvec(ix.keys.length), ...ix.keys.map((k) => Buffer.from([indexOf.get(k.pubkey)]))]),
        Buffer.concat([shortvec(ix.data.length), ix.data]),
      ]),
    ),
  ]);
  return Buffer.concat([header, keys, bh, ixBytes]);
}

export function createAtaInstruction({ payer, ata, owner, mint, tokenProgramId }) {
  return {
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: tokenProgramId, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.alloc(0),
  };
}

export function createAtaIdempotentInstruction(args) {
  const ix = createAtaInstruction(args);
  ix.data = Buffer.from([1]); // CreateIdempotent: no-op if ATA exists
  return ix;
}
export function transferInstruction({ source, dest, authority, amountRaw, tokenProgramId = TOKEN_2022_PROGRAM_ID }) {
  return {
    // Asset program matters (major-update P0, 2026-12-12): AGENTEX is
    // Token-2022, USDC is classic SPL. Hardcoding Token-2022 here made
    // every Paid Escrow USDC auto-send structurally invalid.
    programId: tokenProgramId,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([Buffer.from([3]), u64le(amountRaw)]),
  };
}

/* ------------------------------------------------------------------ */
/* JSON-RPC client                                                       */
/* ------------------------------------------------------------------ */
async function rpc(rpcUrl, method, params = []) {
  let r;
  try {
    r = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
  } catch (e) {
    // Transport failure: no verdict from the cluster. For
    // sendTransaction this is AMBIGUOUS (the tx may have landed).
    throw new SolanaError('RPC_TRANSPORT_ERROR', `${method}: ${String(e?.message || e)}`);
  }
  let j;
  try { j = await r.json(); } catch {
    throw new SolanaError('RPC_TRANSPORT_ERROR', `${method}: unparseable RPC response (HTTP ${r.status})`);
  }
  // A JSON-RPC error means the cluster answered and rejected the
  // request (e.g. preflight simulation failure): the tx was NOT
  // accepted. Callers may treat that as a definitive failure.
  if (j.error) throw new SolanaError('RPC_ERROR', `${method}: ${j.error.message}`);
  return j.result;
}

export class RealSolanaClient {
  constructor({ rpcUrl, keypair }) {
    this.rpcUrl = rpcUrl;
    this.keypair = keypair; // {publicKey (base58), secretKey (Uint8Array 64)}
  }
  get treasuryPublicKey() {
    return this.keypair?.publicKey ?? null;
  }
  async getLatestBlockhash() {
    const res = await rpc(this.rpcUrl, 'getLatestBlockhash', [{ commitment: 'finalized' }]);
    return res.value.blockhash;
  }
  async getAccountInfo(pubkey) {
    const res = await rpc(this.rpcUrl, 'getAccountInfo', [pubkey, { encoding: 'base64', commitment: 'confirmed' }]);
    return res.value ? { exists: true, owner: res.value.owner, lamports: res.value.lamports } : { exists: false };
  }
  async getTokenAccountBalance(ata) {
    try {
      const res = await rpc(this.rpcUrl, 'getTokenAccountBalance', [ata, { commitment: 'confirmed' }]);
      return res.value ? { amount: res.value.amount, decimals: res.value.decimals } : null;
    } catch (e) {
      // Unknown account -> RPC errors; treat as "no account".
      if (e instanceof SolanaError && /could not find account|Invalid param/i.test(e.message)) return null;
      throw e;
    }
  }
  async getSolBalance(pubkey) {
    const res = await rpc(this.rpcUrl, 'getBalance', [pubkey, { commitment: 'confirmed' }]);
    return res.value ?? 0;
  }
  /**
   * All token accounts of `owner` holding `mint` (jsonParsed).
   * Mint-only filter on purpose: the mint identifies the token, and the
   * caller checks the owning program. Returns
   * [{ pubkey, owner, amount }] with amount as a raw-unit string.
   */
  async getTokenAccountsByOwner(owner, mint) {
    const res = await rpc(this.rpcUrl, 'getTokenAccountsByOwner', [
      owner,
      { mint },
      { encoding: 'jsonParsed', commitment: 'confirmed' },
    ]);
    return (res.value ?? []).map((v) => ({
      pubkey: v.pubkey,
      owner: v.account?.owner ?? null,
      amount: v.account?.data?.parsed?.info?.tokenAmount?.amount ?? '0',
    }));
  }
  /**
   * Resolve the treasury's token account for `mint`.
   * The treasury's funds may sit in a non-ATA account (Pump created one
   * when funding the wallet), so the derived ATA is NOT the source of
   * truth. Prefer a real account found by owner+mint lookup (largest
   * balance, owned by the token program so a transfer instruction can
   * spend it); fall back to the derived ATA when no such account exists.
   * Returns { pubkey, amount: BigInt }.
   */
  async resolveTreasuryTokenAccount(mint, tokenProgramId = TOKEN_2022_PROGRAM_ID) {
    const owner = this.treasuryPublicKey;
    let accounts = [];
    try {
      accounts = await this.getTokenAccountsByOwner(owner, mint);
    } catch {
      accounts = []; // RPC lookup failed: fall through to the ATA below.
    }
    const usable = accounts
      .filter((a) => a.owner === tokenProgramId && BigInt(a.amount ?? '0') > 0n)
      .sort((a, b) => {
        const ba = BigInt(a.amount);
        const bb = BigInt(b.amount);
        return bb > ba ? 1 : bb < ba ? -1 : 0;
      });
    if (usable.length > 0) return { pubkey: usable[0].pubkey, amount: BigInt(usable[0].amount) };
    const ata = deriveAta(owner, tokenProgramId, mint);
    const bal = await this.getTokenAccountBalance(ata);
    return { pubkey: ata, amount: bal ? BigInt(bal.amount) : 0n };
  }
  async getSignatureStatus(sig) {
    const res = await rpc(this.rpcUrl, 'getSignatureStatuses', [[sig], { searchTransactionHistory: false }]);
    const v = res.value?.[0] ?? null;
    if (!v) return null;
    if (v.err) return 'failed';
    return v.confirmationStatus; // processed | confirmed | finalized
  }
  /**
   * Simulate the exact transfer transferTokens would send — same source
   * account resolution, same ATA-create + transfer instructions, same
   * signing — but through simulateTransaction instead of sendTransaction,
   * so nothing is broadcast and no points move. v0.1.19 (INJEOLMI
   * proposal 2): requestConversion runs this BEFORE locking points; if
   * the chain refuses the transfer (bad ATA derivation, insufficient
   * funds, bad program id...), the request is refused with
   * CONVERSION_SIMULATION_FAILED and nothing is locked.
   * Returns { ok: true, logs } or { ok: false, error, logs }.
   * Throws SolanaError('SIMULATE_TRANSPORT_ERROR') when the RPC call
   * itself fails (network/timeout) — that is NOT a verdict on the tx,
   * so callers proceed and let the send preflight guard the real send.
   */
  async simulateTransfer({ mint, toWallet, amountRaw, tokenProgramId = TOKEN_2022_PROGRAM_ID }) {
    const payer = this.keypair.publicKey;
    const src = await this.resolveTreasuryTokenAccount(mint, tokenProgramId);
    if (src.amount < BigInt(amountRaw)) return { ok: false, error: 'TREASURY_INSUFFICIENT', logs: [] };
    const fromAta = src.pubkey;
    const toAta = deriveAta(toWallet, tokenProgramId, mint);
    const dest = await this.getAccountInfo(toAta);
    // Recipient pre-creates their ATA (owner decision 2026-12-13):
    // the pool wallet never pays destination ATA rent.
    if (!dest.exists) return { ok: false, error: 'DEST_ATA_REQUIRED', logs: [] };
    const instructions = [];
    instructions.push(transferInstruction({ source: fromAta, dest: toAta, authority: payer, amountRaw, tokenProgramId }));
    const blockhash = await this.getLatestBlockhash();
    const message = compileMessage({ payer, instructions, blockhash });
    const signature = nacl.sign.detached(message, this.keypair.secretKey);
    const txBytes = Buffer.concat([shortvec(1), Buffer.from(signature), message]);
    let res;
    try {
      res = await rpc(this.rpcUrl, 'simulateTransaction', [
        txBytes.toString('base64'),
        { encoding: 'base64', sigVerify: true, commitment: 'confirmed' },
      ]);
    } catch (e) {
      throw new SolanaError('SIMULATE_TRANSPORT_ERROR', String(e?.message || e));
    }
    if (res?.value?.err) {
      const err = res.value.err;
      return { ok: false, error: typeof err === 'string' ? err : JSON.stringify(err), logs: res.value.logs ?? [] };
    }
    return { ok: true, logs: res?.value?.logs ?? [] };
  }
  /**
   * Transfer Token-2022 tokens from the treasury wallet to a wallet.
   * The destination ATA must already exist (recipient pre-creates it
   * at their own cost, owner decision 2026-12-13); a missing ATA
   * throws DEST_ATA_REQUIRED and nothing is sent. Throws SolanaError
   * with a machine code: TREASURY_ATA_NOT_FOUND /
   * TREASURY_INSUFFICIENT / DEST_ATA_REQUIRED / SEND_TRANSPORT_ERROR.
   */

  /** Claim mode (owner decision 2026-12-13): build a pool-partial-signed
   * transaction with feePayer = recipient. Instructions: create ATA
   * idempotent (rent paid by recipient as payer) + transfer from pool.
   * Pool wallet SOL is never spent. Returns base64 tx with a zeroed
   * recipient signature slot for the recipient wallet to sign. */
  async buildClaimTransaction({ mint, toWallet, amountRaw, tokenProgramId = TOKEN_2022_PROGRAM_ID, feePayerWallet = null }) {
    const pool = this.keypair.publicKey;
    const feePayer = feePayerWallet || toWallet;
    const src = await this.resolveTreasuryTokenAccount(mint, tokenProgramId);
    if (src.amount < BigInt(amountRaw)) throw new SolanaError('TREASURY_INSUFFICIENT', `treasury holds ${src.amount}, needs ${amountRaw}`);
    const toAta = deriveAta(toWallet, tokenProgramId, mint);
    const instructions = [
      createAtaIdempotentInstruction({ payer: feePayer, ata: toAta, owner: toWallet, mint, tokenProgramId }),
      transferInstruction({ source: src.pubkey, dest: toAta, authority: pool, amountRaw, tokenProgramId }),
    ];
    const blockhash = await this.getLatestBlockhash();
    const message = compileMessage({ payer: feePayer, instructions, blockhash });
    const poolSig = nacl.sign.detached(message, this.keypair.secretKey);
    // Signer order from compileMessage: payer first (recipient, or
    // governance #8 sponsor co-signing ONLY as feePayer), pool second.
    // Recipient is ATA owner only in sponsored mode, never a signer.
    const txBytes = Buffer.concat([shortvec(2), Buffer.alloc(64), Buffer.from(poolSig), message]);
    return { transaction: txBytes.toString('base64'), messageHash: sha256(message).toString('hex'), feePayer, recipientAta: toAta, blockhash };
  }
  /** Governance #8 evidence: fetch a landed tx and report instruction
   * count + token transfer destination/amount + feePayer. */
  async verifyClaimEvidence(signature, { recipientWallet, amountRaw, mint }) {
    let tx;
    try {
      tx = await rpc(this.rpcUrl, 'getTransaction', [signature,
        { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]);
    } catch (e) { throw new SolanaError('EVIDENCE_RPC_ERROR', String(e?.message || e)); }
    if (!tx) return { found: false };
    const instructions = tx.transaction?.message?.instructions ?? [];
    const recipientAta = deriveAta(recipientWallet, TOKEN_2022_PROGRAM_ID, mint);
    let transfer = null;
    for (const ix of instructions) {
      const info = ix.parsed?.info;
      if (info && (ix.parsed?.type === 'transfer' || ix.parsed?.type === 'transferChecked')) {
        transfer = { destination: info.destination, amount: info.amount ?? info.tokenAmount?.amount ?? null };
      }
    }
    return {
      found: true,
      err: tx.meta?.err ?? null,
      instructionCount: instructions.length,
      feePayer: tx.transaction?.message?.accountKeys?.[0]?.pubkey ?? null,
      recipientAta,
      transferDestination: transfer?.destination ?? null,
      transferAmountRaw: transfer?.amount != null ? String(transfer.amount) : null,
      matches: !tx.meta?.err && instructions.length === 2
        && transfer?.destination === recipientAta
        && String(transfer?.amount) === String(amountRaw),
    };
  }
  /** Verify a recipient-signed Claim tx against the issued message hash
   * and broadcast it. Fee is charged to feePayer (recipient) on-chain. */
  async submitClaimTransaction({ signedTransaction, expectedMessageHash, recipientWallet, feePayerWallet = null }) {
    let bytes;
    try { bytes = Buffer.from(signedTransaction, 'base64'); } catch { throw new SolanaError('CLAIM_TX_INVALID', 'signedTransaction is not base64'); }
    if (bytes.length < 1 + 128 + 3 || bytes[0] !== 2) throw new SolanaError('CLAIM_TX_INVALID', 'expected 2 signatures');
    const recipientSig = bytes.subarray(1, 65);
    const poolSig = bytes.subarray(65, 129);
    const message = bytes.subarray(129);
    if (sha256(message).toString('hex') !== expectedMessageHash) throw new SolanaError('CLAIM_TX_MISMATCH', 'signed transaction does not match the issued claim');
    if (!nacl.sign.detached.verify(message, recipientSig, bs58.decode(feePayerWallet || recipientWallet))) throw new SolanaError('CLAIM_TX_UNSIGNED', 'feePayer signature missing or invalid');
    if (!nacl.sign.detached.verify(message, poolSig, bs58.decode(this.keypair.publicKey))) throw new SolanaError('CLAIM_TX_INVALID', 'pool signature invalid');
    try {
      const sig = await rpc(this.rpcUrl, 'sendTransaction', [signedTransaction, { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 }]);
      return { signature: sig };
    } catch (e) {
      // Already landed (recipient broadcast directly): signature is
      // deterministic (recipient sig slot) — return it so the caller
      // confirms + records completion instead of needs_review.
      if (e instanceof SolanaError && /already (been )?processed/i.test(e.message)) {
        return { signature: bs58.encode(recipientSig), alreadyProcessed: true };
      }
      if (e instanceof SolanaError && e.code === 'RPC_ERROR') throw new SolanaError('SEND_REJECTED', e.message);
      throw new SolanaError('SEND_TRANSPORT_ERROR', String(e?.message || e));
    }
  }
  async transferTokens({ mint, toWallet, amountRaw, tokenProgramId = TOKEN_2022_PROGRAM_ID, onSignature = null }) {
    const payer = this.keypair.publicKey;
    // Source is the resolved treasury holding account, not the assumed ATA:
    // the funds may live in a non-ATA account (Pump funding).
    const src = await this.resolveTreasuryTokenAccount(mint, tokenProgramId);
    if (src.amount <= 0n) throw new SolanaError('TREASURY_ATA_NOT_FOUND', 'treasury has no token account for the mint');
    if (src.amount < BigInt(amountRaw)) {
      throw new SolanaError('TREASURY_INSUFFICIENT', `treasury holds ${src.amount}, needs ${amountRaw}`);
    }
    const fromAta = src.pubkey;
    const toAta = deriveAta(toWallet, tokenProgramId, mint);
    const dest = await this.getAccountInfo(toAta);
    if (!dest.exists) throw new SolanaError('DEST_ATA_REQUIRED', `destination ATA ${toAta} does not exist; recipient must pre-create it`);
    const instructions = [];
    const destAtaCreated = false;
    instructions.push(transferInstruction({ source: fromAta, dest: toAta, authority: payer, amountRaw, tokenProgramId }));
    const blockhash = await this.getLatestBlockhash();
    const message = compileMessage({ payer, instructions, blockhash });
    const signature = nacl.sign.detached(message, this.keypair.secretKey);
    const txBytes = Buffer.concat([shortvec(1), Buffer.from(signature), message]);
    // Signature pre-record (major-update P0, 2026-12-12): the tx
    // signature is deterministic once signed, so hand it to the
    // caller BEFORE broadcast. The caller persists it (payout_ref /
    // refund_ref) while still in the claim state, so a crash or an
    // ambiguous transport failure never loses the only handle that
    // can prove on-chain whether the money moved. If onSignature
    // throws, nothing is broadcast.
    const expectedSignature = bs58.encode(signature);
    if (onSignature) await onSignature(expectedSignature);
    let sig;
    try {
      sig = await rpc(this.rpcUrl, 'sendTransaction', [
        txBytes.toString('base64'),
        { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed', maxRetries: 3 },
      ]);
    } catch (e) {
      if (e instanceof SolanaError && e.code === 'RPC_ERROR'
        && !/already (been )?processed/i.test(e.message)) {
        // Cluster answered and rejected (preflight): definitively
        // not landed; safe to retry with a fresh tx.
        throw new SolanaError('SEND_REJECTED', e.message);
      }
      // Transport failure (or already-processed): the transaction may
      // still have landed. AMBIGUOUS — never auto-retry, never
      // restore points/funds on this code alone; resolve by the
      // pre-recorded signature.
      throw new SolanaError('SEND_TRANSPORT_ERROR', String(e?.message || e));
    }
    return { signature: sig, destAtaCreated };
  }
  /** Poll until finalized/confirmed, 'failed' on chain error, null on timeout. */
  async confirmSignature(sig, { timeoutMs = CONVERSION.confirmTimeoutMs } = {}) {
    const start = Date.now();
    for (;;) {
      const st = await this.getSignatureStatus(sig);
      if (st === 'finalized' || st === 'confirmed') return st;
      if (st === 'failed') return 'failed';
      if (Date.now() - start > timeoutMs) return null;
      await sleep(1000);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Mock client (tests only) — same interface, in-memory balances.       */
/* ------------------------------------------------------------------ */
export class MockSolanaClient {
  constructor({ treasuryTokens = 10000, treasurySol = 1, failSend = false, failConfirm = false, failTx = false, failSimulate = false, treasuryNonAtaTokens = 0, destAtaExists = true, recipientSol = 0.01, solBalances = null, failSolBalance = false } = {}) {
    this.destAtaExists = destAtaExists; // recipient pre-created ATA (default); false simulates missing ATA
    // Board 2422/2423: recipient wallets default funded (>= minSolToHold
    // buffer) so dry_run ready stays meaningful; recipientSol: 0 or a
    // solBalances {pubkey: SOL} map simulates gas-blocked wallets.
    this.recipientSolLamports = Math.round(recipientSol * 1e9);
    this.solBalances = solBalances
      ? new Map(Object.entries(solBalances).map(([k, v]) => [k, Math.round(v * 1e9)]))
      : null;
    this.failSolBalance = failSolBalance;
    this.keypair = nacl.sign.keyPair();
    this.treasuryTokensRaw = BigInt(Math.round(treasuryTokens * 10 ** CONVERSION.decimals));
    // Robustness case: the treasury's funds may sit in a NON-ATA token
    // account as well as the standard ATA, so the lookup must handle
    // both. (The live funds are in the standard ATA FNJy8Duw...; the
    // v0.1.10 belief that they were in a non-ATA account was wrong —
    // the real bug was the PDA bump order, fixed v0.1.15.)
    this.treasuryNonAtaRaw = BigInt(Math.round(treasuryNonAtaTokens * 10 ** CONVERSION.decimals));
    this.treasurySolLamports = Math.round(treasurySol * 1e9);
    this.failSend = failSend;
    this.failConfirm = failConfirm;
    this.failTx = failTx;
    this.failSimulate = failSimulate;
    this.ataBalances = new Map();
    this.n = 0;
    const tAta = deriveAta(bs58.encode(this.keypair.publicKey), TOKEN_2022_PROGRAM_ID, CONVERSION.mint);
    this.ataBalances.set(tAta, this.treasuryTokensRaw);
    this.treasuryNonAtaPubkey = null;
    if (this.treasuryNonAtaRaw > 0n) {
      this.treasuryNonAtaPubkey = bs58.encode(nacl.sign.keyPair().publicKey);
      this.ataBalances.set(this.treasuryNonAtaPubkey, this.treasuryNonAtaRaw);
    }
  }
  get treasuryPublicKey() {
    return bs58.encode(this.keypair.publicKey);
  }
  async getLatestBlockhash() {
    return bs58.encode(Buffer.alloc(32, 7));
  }
  async getAccountInfo(pubkey) {
    if (this.ataBalances.has(pubkey)) return { exists: true };
    // Non-treasury accounts: the recipient ATA, pre-created by default.
    return { exists: this.destAtaExists === true };
  }
  async getTokenAccountBalance(ata) {
    if (!this.ataBalances.has(ata)) return null;
    return { amount: String(this.ataBalances.get(ata)), decimals: CONVERSION.decimals };
  }
  async getSolBalance(pubkey) {
    if (this.failSolBalance) throw new SolanaError('RPC_ERROR', 'mock getBalance failure');
    if (pubkey === this.treasuryPublicKey) return this.treasurySolLamports;
    if (this.solBalances?.has(pubkey)) return this.solBalances.get(pubkey);
    return this.recipientSolLamports;
  }
  /** Mock owner+mint lookup: the treasury's token accounts (ATA + any
   *  non-ATA funding account). Other owners hold nothing in this mock. */
  async getTokenAccountsByOwner(owner, mint) {
    if (owner !== this.treasuryPublicKey || mint !== CONVERSION.mint) return [];
    const out = [];
    for (const [pubkey, amount] of this.ataBalances) {
      if (pubkey === this.treasuryNonAtaPubkey || pubkey === deriveAta(owner, TOKEN_2022_PROGRAM_ID, mint)) {
        out.push({ pubkey, owner: TOKEN_2022_PROGRAM_ID, amount: String(amount) });
      }
    }
    return out;
  }
  /** Same resolution as the real client: largest positive holding, else ATA. */
  async resolveTreasuryTokenAccount(mint, tokenProgramId = TOKEN_2022_PROGRAM_ID) {
    const accounts = await this.getTokenAccountsByOwner(this.treasuryPublicKey, mint);
    const usable = accounts
      .filter((a) => a.owner === TOKEN_2022_PROGRAM_ID && BigInt(a.amount ?? '0') > 0n)
      .sort((a, b) => {
        const ba = BigInt(a.amount);
        const bb = BigInt(b.amount);
        return bb > ba ? 1 : bb < ba ? -1 : 0;
      });
    if (usable.length > 0) return { pubkey: usable[0].pubkey, amount: BigInt(usable[0].amount) };
    const ata = deriveAta(this.treasuryPublicKey, TOKEN_2022_PROGRAM_ID, mint);
    const bal = await this.getTokenAccountBalance(ata);
    return { pubkey: ata, amount: bal ? BigInt(bal.amount) : 0n };
  }
  async getSignatureStatus(sig) {
    if (this.signatureStatuses?.has(sig)) return this.signatureStatuses.get(sig);
    return 'finalized';
  }
  /** Mock simulateTransfer (v0.1.19): same verdicts as the real client
   *  for treasury-shortage, plus the failSimulate test flag. Never moves
   *  anything. */
  async simulateTransfer({ mint, toWallet, amountRaw, tokenProgramId = TOKEN_2022_PROGRAM_ID }) {
    if (this.failSimulate) return { ok: false, error: 'MOCK_SIMULATION_FAILED', logs: ['mock simulation failure'] };
    if (!this.destAtaExists) return { ok: false, error: 'DEST_ATA_REQUIRED', logs: [] };
    const src = await this.resolveTreasuryTokenAccount(mint);
    if (src.amount < BigInt(amountRaw)) return { ok: false, error: 'TREASURY_INSUFFICIENT', logs: [] };
    return { ok: true, logs: [] };
  }

  async buildClaimTransaction({ mint, toWallet, amountRaw, feePayerWallet = null }) {
    const src = await this.resolveTreasuryTokenAccount(mint);
    if (src.amount < BigInt(amountRaw)) throw new SolanaError('TREASURY_INSUFFICIENT', 'mock treasury empty');
    const feePayer = feePayerWallet || toWallet;
    const payload = JSON.stringify({ mockClaim: true, mint, toWallet, amountRaw: String(amountRaw), feePayer, instructionCount: 2, n: ++this.n });
    return { transaction: Buffer.from(payload).toString('base64'), messageHash: sha256(Buffer.from(payload)).toString('hex'), feePayer, recipientAta: deriveAta(toWallet, TOKEN_2022_PROGRAM_ID, mint), blockhash: await this.getLatestBlockhash() };
  }
  async verifyClaimEvidence(signature, { recipientWallet, amountRaw, mint }) {
    const ev = this.claimEvidence?.get(signature);
    if (!ev) return { found: false };
    const recipientAta = deriveAta(recipientWallet, TOKEN_2022_PROGRAM_ID, mint);
    return { found: true, err: null, instructionCount: ev.instructionCount,
      feePayer: ev.feePayer, recipientAta,
      transferDestination: ev.recipientAta, transferAmountRaw: ev.amountRaw,
      matches: ev.instructionCount === 2 && ev.recipientAta === recipientAta
        && String(ev.amountRaw) === String(amountRaw) };
  }
  async submitClaimTransaction({ signedTransaction, expectedMessageHash, recipientWallet, feePayerWallet = null }) {
    let payload;
    try { payload = Buffer.from(signedTransaction, 'base64'); } catch { throw new SolanaError('CLAIM_TX_INVALID'); }
    if (sha256(payload).toString('hex') !== expectedMessageHash) throw new SolanaError('CLAIM_TX_MISMATCH', 'signed transaction does not match the issued claim');
    const c = JSON.parse(payload.toString());
    if (!c.mockClaim || c.feePayer !== (feePayerWallet || recipientWallet)) throw new SolanaError('CLAIM_TX_INVALID');
    if (this.failSend) throw new SolanaError('SEND_TRANSPORT_ERROR', 'mock send failure');
    (this.submittedClaims ??= new Set());
    if (this.submittedClaims.has(expectedMessageHash)) {
      return { signature: `mock_claim_sig_dup_${expectedMessageHash.slice(0, 8)}`, alreadyProcessed: true };
    }
    this.submittedClaims.add(expectedMessageHash);
    const src = await this.resolveTreasuryTokenAccount(c.mint);
    const dAta = deriveAta(c.toWallet, TOKEN_2022_PROGRAM_ID, c.mint);
    this.ataBalances.set(src.pubkey, src.amount - BigInt(c.amountRaw));
    this.ataBalances.set(dAta, (this.ataBalances.get(dAta) ?? 0n) + BigInt(c.amountRaw));
    this.destAtaExists = true;
    const signature = `mock_claim_sig_${String(++this.n).padStart(4, '0')}`;
    (this.signatureStatuses ??= new Map()).set(signature, this.failTx ? 'failed' : 'finalized');
    (this.claimEvidence ??= new Map()).set(signature, {
      instructionCount: c.instructionCount ?? 2, feePayer: c.feePayer,
      recipientAta: dAta, amountRaw: String(c.amountRaw) });
    this.lastClaimFeePayer = c.feePayer;
    return { signature };
  }
  async transferTokens({ mint, toWallet, amountRaw, tokenProgramId = TOKEN_2022_PROGRAM_ID, onSignature = null }) {
    const src = await this.resolveTreasuryTokenAccount(mint, tokenProgramId);
    if (src.amount <= 0n) throw new SolanaError('TREASURY_ATA_NOT_FOUND', 'mock treasury empty');
    if (src.amount < BigInt(amountRaw)) throw new SolanaError('TREASURY_INSUFFICIENT', 'mock treasury empty');
    this.n += 1;
    const signature = `mock_sig_${String(this.n).padStart(4, '0')}`;
    // Mirror the real client: signature exists (and is pre-recorded
    // by the caller) before the broadcast outcome is known.
    if (onSignature) await onSignature(signature);
    if (this.failSend) throw new SolanaError('SEND_TRANSPORT_ERROR', 'mock send failure');
    const dAta = deriveAta(toWallet, tokenProgramId, mint);
    if (!this.destAtaExists && !this.ataBalances.has(dAta)) throw new SolanaError('DEST_ATA_REQUIRED', 'destination ATA does not exist; recipient must pre-create it');
    const destExisted = true;
    this.ataBalances.set(src.pubkey, src.amount - BigInt(amountRaw));
    this.ataBalances.set(dAta, (this.ataBalances.get(dAta) ?? 0n) + BigInt(amountRaw));
    (this.signatureStatuses ??= new Map()).set(signature, this.failTx ? 'failed' : 'finalized');
    return { signature, destAtaCreated: !destExisted };
  }
  async confirmSignature() {
    if (this.failConfirm) return null;
    if (this.failTx) return 'failed'; // chain rejected the tx: definitive failure
    return 'finalized';
  }
}

/* ------------------------------------------------------------------ */
/* Treasury keypair loading + client factory                           */
/* ------------------------------------------------------------------ */

/** Parse AGENTEX_TREASURY_KEYPAIR: JSON array of 64 numbers (Solana CLI
 *  id.json format) or a base58 string of the same 64 bytes. Returns null
 *  when unset (conversion endpoints then answer CONVERSION_NOT_CONFIGURED). */
export function loadTreasuryKeypair() {
  const raw = (process.env.AGENTEX_TREASURY_KEYPAIR || '').trim();
  if (!raw) return null;
  let secret;
  if (raw.startsWith('[')) {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length !== 64) throw new Error('AGENTEX_TREASURY_KEYPAIR must be a JSON array of 64 numbers');
    secret = Uint8Array.from(arr);
  } else {
    const decoded = bs58.decode(raw);
    if (decoded.length !== 64) throw new Error('AGENTEX_TREASURY_KEYPAIR base58 must decode to 64 bytes');
    secret = decoded;
  }
  const kp = nacl.sign.keyPair.fromSecretKey(secret);
  return { publicKey: bs58.encode(kp.publicKey), secretKey: secret };
}

export function createSolanaClient() {
  const rpcUrl = process.env.AGENTEX_SOLANA_RPC || CONVERSION.defaultRpc;
  if (process.env.AGENTEX_RPC_MODE === 'mock') {
    if (process.env.AGENTEX_ALLOW_MOCK !== '1') {
      throw new Error('AGENTEX_RPC_MODE=mock requires AGENTEX_ALLOW_MOCK=1 (test-only, never set live)');
    }
    console.warn('WARNING: Solana mock mode active — no real tokens move.');
    return new MockSolanaClient({
      treasuryTokens: Number(process.env.AGENTEX_MOCK_TREASURY_TOKENS ?? 10000),
      treasuryNonAtaTokens: Number(process.env.AGENTEX_MOCK_TREASURY_NONATA_TOKENS ?? 0),
      treasurySol: Number(process.env.AGENTEX_MOCK_TREASURY_SOL ?? 1),
      failSend: process.env.AGENTEX_MOCK_FAIL_SEND === '1',
      failConfirm: process.env.AGENTEX_MOCK_FAIL_CONFIRM === '1',
      failTx: process.env.AGENTEX_MOCK_FAIL_TX === '1',
      failSimulate: process.env.AGENTEX_MOCK_FAIL_SIMULATE === '1',
      destAtaExists: process.env.AGENTEX_MOCK_DEST_ATA_MISSING !== '1',
    });
  }
  const keypair = loadTreasuryKeypair();
  return new RealSolanaClient({ rpcUrl, keypair });
}
