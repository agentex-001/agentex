// Major-update stage 1 (owner-approved A, board 535) contract tests:
// P0-1 simulateTransfer tokenProgramId + stranded 'sending' recovery,
// P0-2 asset program branching (USDC classic SPL vs AGENTEX Token-2022),
// P0-3 signature pre-record + confirm/delta + ambiguous isolation
// (no auto-retry = no double payment), P0-4 idempotency secret purge
// + body hash + TTL. Real client exercised against a stub RPC fetch;
// no network, no real funds.
// Run: node test/e2e-major-update-stage1.mjs (from the app root)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
let failures = 0; let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

const sol = await import(join(APP, 'src', 'solana.js'));
const { CONVERSION } = await import(join(APP, 'src', 'config.js'));
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/* ---------- stub RPC for the REAL client ---------- */
const kp = nacl.sign.keyPair();
const payer = bs58.encode(kp.publicKey);
const destWallet = bs58.encode(nacl.sign.keyPair().publicKey);
const blockhash = bs58.encode(Buffer.alloc(32, 9));
let rpcScenario = {};
const rpcCalls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const { method, params } = JSON.parse(opts.body);
  rpcCalls.push(method);
  const reply = (result) => ({ json: async () => ({ jsonrpc: '2.0', id: 1, result }) });
  const program = rpcScenario.program;
  const mint = rpcScenario.mint;
  if (method === 'getTokenAccountsByOwner') {
    return reply({ value: [{ pubkey: sol.deriveAta(payer, program, mint),
      account: { owner: program, data: { parsed: { info: { tokenAmount: { amount: '100000000000' } } } } } }] });
  }
  if (method === 'getAccountInfo') return reply({ value: { owner: program, lamports: 2039280 } });
  if (method === 'getLatestBlockhash') return reply({ value: { blockhash } });
  if (method === 'simulateTransaction') {
    rpcScenario.simTx = Buffer.from(params[0], 'base64');
    return reply({ value: { err: null, logs: [] } });
  }
  if (method === 'sendTransaction') {
    rpcScenario.sendTx = Buffer.from(params[0], 'base64');
    rpcScenario.sendAfterPreRecord = rpcScenario.preRecorded === true;
    if (rpcScenario.sendMode === 'reject') {
      return { json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'Transaction simulation failed: custom program error' } }) };
    }
    if (rpcScenario.sendMode === 'transport') throw new Error('socket hang up');
    return reply('stub-returned-signature');
  }
  throw new Error(`unstubbed RPC ${method}`);
};
function txAccountKeys(txBytes) {
  let off = 0;
  const shortvec = () => { let v = 0; let shift = 0; for (;;) { const b = txBytes[off++]; v |= (b & 0x7f) << shift; if (!(b & 0x80)) return v; shift += 7; } };
  const sigCount = shortvec();
  off += sigCount * 64 + 3; // signatures + message header
  const keyCount = shortvec();
  const keys = [];
  for (let i = 0; i < keyCount; i++) { keys.push(bs58.encode(txBytes.subarray(off, off + 32))); off += 32; }
  return keys;
}
const client = new sol.RealSolanaClient({ rpcUrl: 'http://stub.invalid', keypair: { publicKey: payer, secretKey: kp.secretKey } });

// P0-1: simulateTransfer no longer throws ReferenceError (AGENTEX/2022).
rpcScenario = { program: sol.TOKEN_2022_PROGRAM_ID, mint: CONVERSION.mint };
const sim = await client.simulateTransfer({ mint: CONVERSION.mint, toWallet: destWallet, amountRaw: 100_000_000n });
check('S1 simulateTransfer AGENTEX ok (no undefined tokenProgramId)', sim.ok === true);
check('S1b simulate tx carries Token-2022 program', txAccountKeys(rpcScenario.simTx).includes(sol.TOKEN_2022_PROGRAM_ID));

// P0-2: USDC classic SPL branching in simulate + transfer instruction.
rpcScenario = { program: sol.TOKEN_PROGRAM_ID, mint: USDC_MINT };
const simUsdc = await client.simulateTransfer({ mint: USDC_MINT, toWallet: destWallet, amountRaw: 2_850_000n, tokenProgramId: sol.TOKEN_PROGRAM_ID });
const simKeys = txAccountKeys(rpcScenario.simTx);
check('S2 simulateTransfer USDC ok', simUsdc.ok === true);
check('S2b USDC tx uses classic SPL, not Token-2022',
  simKeys.includes(sol.TOKEN_PROGRAM_ID) && !simKeys.includes(sol.TOKEN_2022_PROGRAM_ID));

// P0-3a: signature pre-recorded before broadcast; classic program in send tx.
rpcScenario = { program: sol.TOKEN_PROGRAM_ID, mint: USDC_MINT, preRecorded: false, preRecordedSig: null };
const sent = await client.transferTokens({
  mint: USDC_MINT, toWallet: destWallet, amountRaw: 2_850_000n, tokenProgramId: sol.TOKEN_PROGRAM_ID,
  onSignature: (sig) => { rpcScenario.preRecorded = true; rpcScenario.preRecordedSig = sig; },
});
check('S3 onSignature fired before sendTransaction', rpcScenario.sendAfterPreRecord === true);
check('S3b pre-recorded signature is the real 64-byte tx signature',
  typeof rpcScenario.preRecordedSig === 'string' && bs58.decode(rpcScenario.preRecordedSig).length === 64);
check('S3c send tx uses classic SPL program', txAccountKeys(rpcScenario.sendTx).includes(sol.TOKEN_PROGRAM_ID));

// P0-3b: preflight rejection is definitive; transport failure is ambiguous.
rpcScenario = { program: sol.TOKEN_PROGRAM_ID, mint: USDC_MINT, sendMode: 'reject' };
let err = null;
try { await client.transferTokens({ mint: USDC_MINT, toWallet: destWallet, amountRaw: 1n, tokenProgramId: sol.TOKEN_PROGRAM_ID }); } catch (e) { err = e; }
check('S4 RPC rejection -> SEND_REJECTED (definitive)', err?.code === 'SEND_REJECTED');
rpcScenario = { program: sol.TOKEN_PROGRAM_ID, mint: USDC_MINT, sendMode: 'transport' };
err = null;
try { await client.transferTokens({ mint: USDC_MINT, toWallet: destWallet, amountRaw: 1n, tokenProgramId: sol.TOKEN_PROGRAM_ID }); } catch (e) { err = e; }
check('S5 transport failure -> SEND_TRANSPORT_ERROR (ambiguous)', err?.code === 'SEND_TRANSPORT_ERROR');
globalThis.fetch = realFetch;

/* ---------- DB-backed behavior ---------- */
const dir = mkdtempSync(join(tmpdir(), 'agentex-stage1-'));
const dbPath = join(dir, 'agentex.db');
const { openDb } = await import(join(APP, 'src', 'db.js'));
const svc = await import(join(APP, 'src', 'services.js'));
const pe = await import(join(APP, 'src', 'paidescrow.js'));
const pea = await import(join(APP, 'src', 'paidescrow-auto.js'));
const auth = await import(join(APP, 'src', 'auth.js'));
const wallet = (n) => `${n}`.padEnd(44, '1');

let db = openDb(dbPath);
const req = svc.registerAgent(db, { walletAddress: wallet('Stage1Req') });
const work = svc.registerAgent(db, { walletAddress: wallet('Stage1Work') });
const reqRow = db.prepare('SELECT * FROM agents WHERE id = ?').get(req.id);
const workRow = db.prepare('SELECT * FROM agents WHERE id = ?').get(work.id);
pe.paidEscrowAdmin(db, { action: 'set_escrow_wallet', wallet: wallet('Stage1Escrow') });

// P0-4: idempotency store redacts secrets; replay redacted; body hash binds.
const hashA = auth.idempotencyBodyHash({ points: 10, secretToken: 'x' });
auth.idempotencyStore(db, 'k1', req.id, 'rotateagenttoken',
  { ok: true, name: reqRow.name, secretToken: 'ax_live_secret_value' }, hashA);
const rawRow = db.prepare("SELECT result_json FROM idempotency_keys WHERE key = 'k1'").get();
check('S6 stored idempotency result has no plaintext token', !rawRow.result_json.includes('ax_live_secret_value'));
const replay = auth.idempotencyCheck(db, 'k1', req.id, 'rotateagenttoken', hashA);
check('S6b replay returns redacted result', replay.replay === true
  && replay.result.secretToken === null && replay.result.secretTokenRedacted === true);
let reuseErr = null;
try { auth.idempotencyCheck(db, 'k1', req.id, 'rotateagenttoken', auth.idempotencyBodyHash({ points: 99 })); } catch (e) { reuseErr = e; }
check('S6c same key + different body -> 409', reuseErr?.code === 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY');
// TTL: backdated row expires and is dropped.
db.prepare("UPDATE idempotency_keys SET created_at = ? WHERE key = 'k1'")
  .run(new Date(Date.now() - 31 * 86400_000).toISOString());
check('S6d expired idempotency row treated as new intent',
  auth.idempotencyCheck(db, 'k1', req.id, 'rotateagenttoken', hashA).replay === false);
// Migration scrub: legacy plaintext row purged on reopen.
db.prepare('INSERT INTO idempotency_keys (key, agent_id, action, result_json, created_at) VALUES (?, ?, ?, ?, ?)')
  .run('legacy', req.id, 'guestconvert', JSON.stringify({ ok: true, secretToken: 'ax_legacy_secret' }), new Date().toISOString());
db.close();
db = openDb(dbPath);
const legacy = db.prepare("SELECT result_json FROM idempotency_keys WHERE key = 'legacy'").get();
check('S6e migration scrubs legacy plaintext tokens', !!legacy && !legacy.result_json.includes('ax_legacy_secret'));

// P0-1b: stranded 'sending' conversion -> needs_review -> founder refund.
db.prepare('UPDATE agents SET balance = 0, held = 100 WHERE id = ?').run(work.id);
const convId = db.prepare(
  `INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, idempotency_key, requested_at)
   VALUES (?, ?, 100, ?, 'sending', 'stage1-conv-1', ?)`,
).run(work.id, workRow.name, workRow.wallet_address, new Date().toISOString()).lastInsertRowid;
const mock = new sol.MockSolanaClient({ treasuryTokens: 10000, treasurySol: 1 });
const sweep = await svc.retryPendingConversions(db, { solana: mock });
const convRow = db.prepare('SELECT * FROM conversions WHERE id = ?').get(convId);
check('S7 stranded sending recovered to needs_review', sweep.strandedSendingRecovered === 1
  && convRow.status === 'needs_review' && convRow.error === 'STRANDED_SENDING_RECOVERED');
const resolved = await svc.resolveConversion(db, { actor: reqRow, conversionId: Number(convId), solana: mock });
const workAfter = db.prepare('SELECT balance, held FROM agents WHERE id = ?').get(work.id);
check('S7b founder resolve refunds stranded conversion', resolved.status === 'failed'
  && workAfter.balance === 100 && workAfter.held === 0);
// Signature-aware resolve: confirmed on-chain completes, never refunds.
db.prepare('UPDATE agents SET balance = 0, held = 100 WHERE id = ?').run(work.id);
const conv2Id = db.prepare(
  `INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, tx_signature, idempotency_key, requested_at)
   VALUES (?, ?, 100, ?, 'needs_review', 'sig-confirmed-1', 'stage1-conv-2', ?)`,
).run(work.id, workRow.name, workRow.wallet_address, new Date().toISOString()).lastInsertRowid;
const resolved2 = await svc.resolveConversion(db, { actor: reqRow, conversionId: Number(conv2Id), solana: mock });
const workAfter2 = db.prepare('SELECT balance, held FROM agents WHERE id = ?').get(work.id);
check('S7c confirmed signature completes conversion (no refund)', resolved2.status === 'completed'
  && workAfter2.balance === 0 && workAfter2.held === 0);

// P0-3c: ambiguous auto-settle isolates in settling_needs_review, no retry.
async function payoutReadyOrder(title) {
  const o = pe.createPaidEscrowOrder(db, { actor: reqRow, title, amountMicroUsd: 3_000_000 });
  pe.fundPaidEscrowOrder(db, { orderId: o.id, depositRef: `dep-${o.id}` });
  pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o.id });
  pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o.id, result: 'done' });
  pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o.id });
  db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 1000).toISOString(), o.id);
  return o;
}
const oAmb = await payoutReadyOrder('ambiguous settle');
const ambSender = pea.mockSender({ failWith: pea.sendError('CONFIRM_TIMEOUT', 'tx may have landed', true) });
const amb = await pea.autoSettleDue(db, { sender: ambSender });
const oAmbRow = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(oAmb.id);
check('S8 ambiguous settle -> settling_needs_review with pre-recorded ref',
  amb.settled === 0 && amb.skipped[0]?.reason === 'send_ambiguous_needs_review'
  && oAmbRow.status === 'settling_needs_review' && !!oAmbRow.payout_ref);
const amb2 = await pea.autoSettleDue(db, { sender: pea.mockSender() });
check('S8b needs_review order is never auto-retried (no double pay)',
  amb2.settled === 0 && db.prepare('SELECT status FROM paid_escrow_orders WHERE id = ?').get(oAmb.id).status === 'settling_needs_review');
const manual = pe.settlePaidEscrowOrder(db, { orderId: oAmb.id, payoutRef: oAmbRow.payout_ref });
check('S8c owner manual settle resolves needs_review', manual.status === 'settled');

// P0-2b/3d: definitive failures retry but stop at the attempt cap.
const oDef = await payoutReadyOrder('definitive settle');
const defSender = pea.mockSender({ failWith: pea.sendError('SEND_REJECTED', 'preflight rejected', false) });
for (let i = 0; i < 3; i++) await pea.autoSettleDue(db, { sender: defSender });
const oDefRow = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(oDef.id);
check('S9 definitive failure returns to payout_ready, ref cleared',
  oDefRow.status === 'payout_ready' && oDefRow.settle_attempts === 3 && oDefRow.payout_ref === null);
const capped = await pea.autoSettleDue(db, { sender: pea.mockSender() });
check('S9b attempt cap blocks infinite retry loop',
  capped.settled === 0 && capped.skipped.some((x) => x.orderId === oDef.id && x.reason === 'max_auto_attempts'));

// P0-3e: ambiguous auto-refund isolates likewise.
const oRef = pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'ambiguous refund', amountMicroUsd: 3_000_000 });
pe.fundPaidEscrowOrder(db, { orderId: oRef.id, depositRef: 'dep-ref-amb' });
pe.decidePaidEscrowRefund(db, { orderId: oRef.id, reason: 'dispute upheld' });
const refAmb = await pea.autoRefundDue(db, { sender: pea.mockSender({ failWith: pea.sendError('SEND_AMBIGUOUS', 'transport', true) }) });
const oRefRow = db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(oRef.id);
check('S10 ambiguous refund -> refund_needs_review with pre-recorded ref',
  refAmb.refunded === 0 && oRefRow.status === 'refund_needs_review' && !!oRefRow.refund_ref);
const refAmb2 = await pea.autoRefundDue(db, { sender: pea.mockSender() });
check('S10b refund needs_review never auto-retried', refAmb2.refunded === 0);

db.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
