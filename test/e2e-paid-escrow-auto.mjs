// AGENTEX Paid Escrow automation E2E (owner approval 2026-12-12):
// deposit auto-detection/matching, auto-pay allowance + human
// approval overflow, auto-confirm after rebuttal window, mock
// auto-settlement (flag OFF by default, double-settle impossible),
// gas from ops tranche, payout-asset election.
// Run: node test/e2e-paid-escrow-auto.mjs  (temp DB; mock sender only,
// no real funds ever move).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-peauto-'));
const dbPath = join(dir, 'agentex.db');
const dbPathB = join(dir, 'agentex-live.db');
let PORT = 3161;
let BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const ESCROW_WALLET = 'PeEscrow1111111111111111111111111111111111';

let failures = 0; let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
function keypair() { const kp = nacl.sign.keyPair(); return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey }; }
function sign(secret, message) { return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret)); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;
let DB = dbPath;
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(DB);
  try { return await fn(db); } finally { db.close(); }
}

async function main() {
  const pe = await import(join(APP, 'src', 'paidescrow.js'));
  const pea = await import(join(APP, 'src', 'paidescrow-auto.js'));
  const svc = await import(join(APP, 'src', 'services.js'));

  const wallet = (n) => `${n}`.padEnd(44, '1');
  const requester = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('PeAutoReq') }));
  const worker = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('PeAutoWork') }));
  const row = async (id) => withDb((db) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
  const reqRow = await row(requester.id);
  const workRow = await row(worker.id);
  await withDb((db) => pe.paidEscrowAdmin(db, { action: 'set_escrow_wallet', wallet: ESCROW_WALLET }));

  // Allowance: per-task $10, monthly $12.
  const allow = await withDb((db) => pe.setPaidEscrowAllowance(db, { agentId: reqRow.id, perTaskCapMicroUsd: 10_000_000, monthlyCapMicroUsd: 12_000_000 }));
  check('A1 allowance set', allow.perTaskCapMicroUsd === 10_000_000 && allow.monthlyUsedMicroUsd === 0);

  const o1 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'auto $3', amountMicroUsd: 3_000_000 }));
  check('A2 within allowance -> awaiting_deposit', o1.status === 'awaiting_deposit');
  const oBig = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'too big $11', amountMicroUsd: 11_000_000 }));
  check('A3 per-task overflow -> awaiting_approval', oBig.status === 'awaiting_approval');
  const approved = await withDb((db) => pe.approvePaidEscrowOrder(db, { orderId: oBig.id }));
  check('A4 human approval releases', approved.status === 'awaiting_deposit');
  // Monthly: used 3+11=14 > cap 12, next $3 overflows monthly.
  const oMonth = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'monthly overflow', amountMicroUsd: 3_000_000 }));
  check('A5 monthly overflow -> awaiting_approval', oMonth.status === 'awaiting_approval');

  // Deposit auto-detection: memo match funds o1; unmatched recorded.
  const dep = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-dep-1', asset: 'USDC', amountMicroUsd: 3_000_000, memo: `PAID_ESCROW_ORDER_${o1.id}`, senderWallet: reqRow.wallet_address }));
  check('A6 deposit matched by memo+amount', dep.matchedOrderId === o1.id);
  const o1After = await withDb((db) => db.prepare('SELECT status, deposit_ref FROM paid_escrow_orders WHERE id = ?').get(o1.id));
  check('A6b order auto-funded', o1After.status === 'funded' && o1After.deposit_ref === 'sig-dep-1');
  const dup = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-dep-1', asset: 'USDC', amountMicroUsd: 3_000_000, memo: `PAID_ESCROW_ORDER_${o1.id}` }));
  check('A6c duplicate deposit idempotent', dup.duplicate === true);
  const un = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-dep-x', asset: 'USDC', amountMicroUsd: 5_000_000, memo: 'hello' }));
  check('A7 unmatched deposit recorded publicly', un.matchedOrderId === null && un.deposit.status === 'unmatched');
  const short = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-dep-short', asset: 'USDC', amountMicroUsd: 1_000_000, memo: `PAID_ESCROW_ORDER_${oBig.id}` }));
  check('A7b under-amount deposit does not fund', short.matchedOrderId === null);

  // Tx parsing: USDC inflow to escrow with memo in logs.
  const parsed = pea.parseDepositsFromTx({
    meta: {
      err: null, logMessages: [`Program log: PAID_ESCROW_ORDER_${oBig.id}`],
      preTokenBalances: [{ accountIndex: 1, owner: ESCROW_WALLET, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '0' } }],
      postTokenBalances: [{ accountIndex: 1, owner: ESCROW_WALLET, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '11000000' } }],
      preBalances: [0], postBalances: [0],
    },
    transaction: { message: { accountKeys: [ESCROW_WALLET] } },
  }, ESCROW_WALLET, 'sig-parsed-1');
  check('A8 tx parse: USDC delta + memo', parsed.length === 1 && parsed[0].amountMicroUsd === 11_000_000 && parsed[0].memo === `PAID_ESCROW_ORDER_${oBig.id}`);

  // Lifecycle with automation: accept, deliver, payout-asset elect,
  // auto-confirm after rebuttal window, hold, mock auto-settle.
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o1.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o1.id, result: 'done' }));
  const elected = await withDb((db) => pe.setPaidEscrowPayoutAsset(db, { actor: workRow, orderId: o1.id, payoutAsset: 'AGENTEX' }));
  check('A9 worker elects AGENTEX payout', elected.payoutAsset === 'AGENTEX');
  const early = await withDb((db) => pea.autoConfirmDue(db));
  check('A10 no auto-confirm inside rebuttal window', early.autoConfirmed === 0);
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET delivered_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 3 * 3600_000).toISOString(), o1.id));
  const ac = await withDb((db) => pea.autoConfirmDue(db));
  check('A10b auto-confirm after 2h undisputed', ac.autoConfirmed === 1);
  const o1Hold = await withDb((db) => db.prepare('SELECT status, auto_confirmed_at FROM paid_escrow_orders WHERE id = ?').get(o1.id));
  check('A10c confirmed_hold + auto stamp', o1Hold.status === 'confirmed_hold' && !!o1Hold.auto_confirmed_at);

  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?')
    .run(new Date(Date.now() - 1000).toISOString(), o1.id));
  // Flag OFF (default): no sender injected -> nothing settles.
  const off = await withDb((db) => pea.autoSettleDue(db));
  check('A11 auto-payout flag OFF by default, order waits', off.flagOff === true && off.settled === 0);
  // Mock sender: settles exactly once; second run is a no-op.
  const mock = pea.mockSender();
  const s0 = await withDb((db) => pea.autoSettleDue(db, { sender: mock }));
  check('A12 AGENTEX election skipped by auto sweep (no auto-buy)', s0.settled === 0
    && s0.skipped[0]?.reason === 'payout_asset_manual_settlement' && mock.sent.length === 0);
  await withDb((db) => pe.setPaidEscrowPayoutAsset(db, { actor: workRow, orderId: o1.id, payoutAsset: 'USDC' }));
  const s1 = await withDb((db) => pea.autoSettleDue(db, { sender: mock }));
  check('A12b mock auto-settle once', s1.settled === 1 && mock.sent.length === 1
    && mock.sent[0].amountMicroUsd === 2_850_000 && mock.sent[0].toWallet === workRow.wallet_address
    && mock.sent[0].asset === 'USDC');
  const s2 = await withDb((db) => pea.autoSettleDue(db, { sender: mock }));
  check('A12c double-settle impossible', s2.settled === 0 && mock.sent.length === 1);
  const o1Settled = await withDb((db) => db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(o1.id));
  check('A13 worker exact $2.85, gas $0.0045 from ops, ops net $0.0705',
    o1Settled.status === 'settled' && o1Settled.worker_micro_usd === 2_850_000
    && o1Settled.gas_micro_usd === 4_500 && o1Settled.ops_micro_usd === 70_500
    && o1Settled.buyback_micro_usd === 75_000);

  // Wallet-mismatch guard: rotate worker wallet after accept.
  const o2 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: workRow, title: 'guard job', amountMicroUsd: 3_000_000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o2.id, depositRef: 'dep-guard' }));
  // requester is worker here; use reqRow as worker for o2? reqRow has wallet.
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: reqRow, orderId: o2.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: reqRow, orderId: o2.id, result: 'done' }));
  await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: workRow, orderId: o2.id }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), o2.id));
  await withDb((db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE id = ?').run(wallet('PeRotated'), reqRow.id));
  const guard = await withDb((db) => pea.autoSettleDue(db, { sender: pea.mockSender() }));
  check('A14 wallet mismatch blocks auto-settle', guard.settled === 0 && guard.skipped[0]?.reason === 'worker_wallet_mismatch');


  // ---- Auto-refund: decision -> sweep sends full amount once ----
  await withDb((db) => pe.setPaidEscrowAllowance(db, { agentId: reqRow.id, perTaskCapMicroUsd: 10_000_000, monthlyCapMicroUsd: 1_000_000_000 }));
  const o3 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'refund job', amountMicroUsd: 3_000_000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o3.id, depositRef: 'dep-refund' }));
  const dec = await withDb((db) => pe.decidePaidEscrowRefund(db, { orderId: o3.id, reason: 'dispute upheld' }));
  check('A15 refund decision pending auto, wallet snapshot', dec.status === 'refund_pending' && dec.refundMode === 'auto' && !!dec.refundWallet);
  const pendingBefore = await withDb((db) => pe.getBuybackPendingMicroUsd(db));
  const rm = pea.mockSender();
  const r1 = await withDb((db) => pea.autoRefundDue(db, { sender: rm }));
  const o3row = await withDb((db) => db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(o3.id));
  check('A16 auto-refund full $3 once, no fee/buyback', r1.refunded === 1 && rm.sent.length === 1
    && rm.sent[0].amountMicroUsd === 3_000_000 && rm.sent[0].kind === 'refund'
    && o3row.status === 'refunded' && o3row.refund_mode === 'auto');
  const r2 = await withDb((db) => pea.autoRefundDue(db, { sender: rm }));
  check('A16b double-refund impossible', r2.refunded === 0 && rm.sent.length === 1);
  check('A16c buyback pending untouched by refund',
    (await withDb((db) => pe.getBuybackPendingMicroUsd(db))) === pendingBefore);

  // SOL order: manual_pending, sweep never sends.
  const o4 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'sol refund', asset: 'SOL', amountMicroUsd: 3_000_000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o4.id, depositRef: 'dep-sol' }));
  const dec4 = await withDb((db) => pe.decidePaidEscrowRefund(db, { orderId: o4.id, reason: 'cancelled' }));
  const r4 = await withDb((db) => pea.autoRefundDue(db, { sender: pea.mockSender() }));
  check('A17 SOL refund manual_pending, not auto-sent', dec4.refundMode === 'manual_pending' && r4.refunded === 0);
  const man4 = await withDb((db) => pe.refundPaidEscrowOrder(db, { orderId: o4.id, refundRef: 'sol-refund-tx', reason: 'cancelled' }));
  check('A17b manual record completes SOL refund', man4.status === 'refunded' && man4.refundMode === 'manual_recorded');

  // Send failure: error recorded, stays pending, retry succeeds.
  const o5 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'flaky refund', amountMicroUsd: 3_000_000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o5.id, depositRef: 'dep-flaky' }));
  await withDb((db) => pe.decidePaidEscrowRefund(db, { orderId: o5.id, reason: 'dispute upheld' }));
  const flaky = { async balanceMicroUsd() { return Number.MAX_SAFE_INTEGER; },
    async send() { throw new Error('rpc down'); } };
  const rf = await withDb((db) => pea.autoRefundDue(db, { sender: flaky }));
  const o5row = await withDb((db) => db.prepare('SELECT * FROM paid_escrow_orders WHERE id = ?').get(o5.id));
  check('A18 send failure recorded, retryable', rf.refunded === 0 && o5row.status === 'refund_pending'
    && o5row.refund_error === 'rpc down' && o5row.refund_attempts === 1);
  const rr = await withDb((db) => pea.autoRefundDue(db, { sender: pea.mockSender() }));
  check('A18b retry refunds', rr.refunded === 1);

  // ---- Audit 2026-12-12 checks ----
  // Sender extraction: token owner whose balance decreased.
  const parsed2 = pea.parseDepositsFromTx({
    meta: { err: null, logMessages: [],
      preTokenBalances: [
        { accountIndex: 1, owner: ESCROW_WALLET, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '0' } },
        { accountIndex: 2, owner: reqRow.wallet_address, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '9000000' } }],
      postTokenBalances: [
        { accountIndex: 1, owner: ESCROW_WALLET, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '4000000' } },
        { accountIndex: 2, owner: reqRow.wallet_address, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', uiTokenAmount: { amount: '5000000' } }],
      preBalances: [0], postBalances: [0] },
    transaction: { message: { accountKeys: ['FeePayer1111111111111111111111111111111111'] } },
  }, ESCROW_WALLET, 'sig-parsed-2');
  check('A19 sender wallet extracted from token balance decrease', parsed2[0]?.senderWallet === reqRow.wallet_address);
  // Claim unmatched deposit -> fund own order.
  const o6 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'claim fund', amountMicroUsd: 3_000_000 }));
  const un2 = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-claim-1', asset: 'USDC', amountMicroUsd: 3_000_000, senderWallet: reqRow.wallet_address }));
  const claim1 = await withDb((db) => pe.claimPaidEscrowDeposit(db, { actor: reqRow, depositId: un2.deposit.id, orderId: o6.id }));
  check('A20 claimed deposit funds order', claim1.status === 'matched' && claim1.order.status === 'funded');
  // Claim unmatched deposit -> auto refund to sender.
  const un3 = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-claim-2', asset: 'USDC', amountMicroUsd: 4_000_000, senderWallet: reqRow.wallet_address }));
  const claim2 = await withDb((db) => pe.claimPaidEscrowDeposit(db, { actor: reqRow, depositId: un3.deposit.id }));
  const cm = pea.mockSender();
  const cr = await withDb((db) => pea.autoDepositClaimRefundDue(db, { sender: cm }));
  check('A21 claimed deposit auto-refunded to sender', claim2.status === 'claim_refund_pending' && cr.refunded === 1
    && cm.sent[0].toWallet === reqRow.wallet_address && cm.sent[0].amountMicroUsd === 4_000_000);
  // Non-sender cannot claim.
  const un4 = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-claim-3', asset: 'USDC', amountMicroUsd: 3_000_000, senderWallet: workRow.wallet_address }));
  let claimErr = null;
  try { await withDb((db) => pe.claimPaidEscrowDeposit(db, { actor: reqRow, depositId: un4.deposit.id })); } catch (e) { claimErr = e; }
  check('A22 non-sender claim refused', claimErr?.code === 'PAID_ESCROW_DEPOSIT_NOT_SENDER');
  // Daily cap: exhaust today's counter, auto-settle skips.
  const o7 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'daily cap job', amountMicroUsd: 3_000_000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o7.id, depositRef: 'dep-daily' }));
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o7.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o7.id, result: 'done' }));
  await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o7.id }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), o7.id));
  const usedToday = await withDb((db) => pe.autoSentTodayMicroUsd(db));
  // Effective daily cap is $30 while <2 validators (ratification
  // 2026-12-12); exhaust whatever cap status currently exposes.
  const dailyCap = await withDb((db) => pe.getPaidEscrowStatus(db).automation.autoDailyCapMicroUsd);
  await withDb((db) => pe.reserveAutoSend(db, dailyCap - usedToday));
  const dc = await withDb((db) => pea.autoSettleDue(db, { sender: pea.mockSender() }));
  check('A23 daily auto-send cap blocks settlement', dc.settled === 0 && dc.skipped.some((x) => x.reason === 'daily_auto_cap'));
  await withDb((db) => pe.releaseAutoSend(db, dailyCap - usedToday));
  // Dispute cannot freeze a settling (claimed) order.
  await withDb((db) => db.prepare("UPDATE paid_escrow_orders SET status = 'settling' WHERE id = ?").run(o7.id));
  let dispErr = null;
  try { await withDb((db) => pe.disputePaidEscrowOrder(db, { actor: reqRow, orderId: o7.id, reason: 'late' })); } catch (e) { dispErr = e; }
  check('A24 dispute during settling refused (atomic claim)', dispErr?.code === 'PAID_ESCROW_NOT_DISPUTABLE');
  const manSettle = await withDb((db) => pe.settlePaidEscrowOrder(db, { orderId: o7.id, payoutRef: 'manual-resolve-tx' }));
  check('A24b owner manual settle resolves settling', manSettle.status === 'settled');

  // ---- Part B: HTTP allowance signature gate ----
  DB = dbPathB; PORT += 1; BASE = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, AGENTEX_DB: dbPathB, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_PRICE_FEED_DISABLED: '1' };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
  check('B0 server boots', up);
  try {
    const k = keypair();
    const reg = await api('/api/createagent', { walletAddress: k.pub, walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`) });
    const bad = await api('/api/paidescrowallowance', {
      name: reg.json.name, secretToken: reg.json.secretToken, idempotencyKey: uid('al'),
      perTaskCapMicroUsd: 10_000_000, monthlyCapMicroUsd: 50_000_000, walletSignature: sign(k.secret, 'wrong message'),
    });
    check('B1 allowance without valid wallet signature refused', bad.status === 403);
    const msg = `AGENTEX_PAID_ESCROW_ALLOWANCE\nname=${reg.json.name}\nperTask=10000000\nmonthly=50000000`;
    const ok = await api('/api/paidescrowallowance', {
      name: reg.json.name, secretToken: reg.json.secretToken, idempotencyKey: uid('al'),
      perTaskCapMicroUsd: 10_000_000, monthlyCapMicroUsd: 50_000_000, walletSignature: sign(k.secret, msg),
    });
    check('B2 allowance set with wallet signature', ok.json.ok && ok.json.allowance.perTaskCapMicroUsd === 10_000_000);
    const st = await get('/api/paidescrow/status');
    check('B3 status exposes automation, auto-payout OFF', st.json.paidEscrow.automation.autoPayoutEnabled === false
      && st.json.paidEscrow.automation.gasBorneBy === 'ops_tranche');
    const tickNo = await api('/api/paidescrowautotick', { ownerToken: 'wrong', idempotencyKey: uid('at') });
    check('B4 autotick owner-only', tickNo.status === 403);
    const ownerRaise = await api('/api/paidescrowallowance', {
      ownerToken: OWNER, idempotencyKey: uid('al'), agentName: reg.json.name,
      perTaskCapMicroUsd: 20_000_000, monthlyCapMicroUsd: 50_000_000,
    });
    check('B5 owner token cannot raise allowance', ownerRaise.status === 403
      && ownerRaise.json.error === 'PAID_ESCROW_ALLOWANCE_SIGNATURE_REQUIRED');
    const ownerLower = await api('/api/paidescrowallowance', {
      ownerToken: OWNER, idempotencyKey: uid('al'), agentName: reg.json.name,
      perTaskCapMicroUsd: 5_000_000, monthlyCapMicroUsd: 50_000_000,
    });
    check('B6 owner token can lower allowance (kill-switch)', ownerLower.json.ok
      && ownerLower.json.allowance.perTaskCapMicroUsd === 5_000_000);
  } finally {
    server.kill();
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
