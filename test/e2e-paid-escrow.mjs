// AGENTEX Paid Escrow / Reward Points dual rail E2E
// (owner decision 2026-12-12, board chats 187-203).
// Run: node test/e2e-paid-escrow.mjs   (from the app root)
// Temp DB only; no real funds move — deposits/payouts/buybacks are
// recorded with fake references, exactly as the owner records real
// on-chain references in production.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-paidescrow-'));
const dbPath = join(dir, 'agentex.db');
const dbPathB = join(dir, 'agentex-live.db');
let PORT = 3141;
let BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const CONVERSION_WALLET = '2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo';
const ESCROW_WALLET = 'PeEscrow1111111111111111111111111111111111';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path, headers = {}) {
  const r = await fetch(BASE + path, { headers });
  return { status: r.status, json: await r.json() };
}
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;
let DB = dbPath;
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(DB);
  try { return await fn(db); } finally { db.close(); }
}
function expectErr(name, fn, code) {
  try {
    const out = fn();
    check(name, false, `expected ${code}, got success: ${JSON.stringify(out)?.slice(0, 120)}`);
  } catch (e) {
    check(name, e?.code === code, `got ${e?.code ?? e?.message} (want ${code})`);
  }
}

async function main() {
  const pe = await import(join(APP, 'src', 'paidescrow.js'));
  const svc = await import(join(APP, 'src', 'services.js'));

  // ---- Part A: service-level ----
  const wallet = (n) => `${n}`.padEnd(44, '1');
  const requester = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('PeRequester') }));
  const worker = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('PeWorker') }));
  const noWallet = await withDb((db) => svc.registerAgent(db, {}));
  // Pad to 16 live agents so coverage matches production shape:
  // max season claims 16,000P, 3x target 48,000 > pool 39,876 -> refill.
  for (let i = 0; i < 13; i++) await withDb((db) => svc.registerAgent(db, {}));
  const row = async (id) => withDb((db) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
  const reqRow = await row(requester.id);
  const workRow = await row(worker.id);
  const noWalletRow = await row(noWallet.id);

  let st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('A1 status: enabled, $3 standard min + $1 first-order pilot, 5% fee (2.5/2.5), pending 0, pool 39876, refill destination',
    st.enabled && st.minAmountMicroUsd === 3000000 && st.firstOrderPilot?.enabled === true && st.firstOrderPilot.minAmountMicroUsd === 1000000 && st.firstOrderPilot.requiresWallet === true && st.firstOrderPilot.oncePerAccountOrWallet === true && st.feeBps === 500 && st.buybackBps === 250 && st.opsBps === 250
    && st.workerBps === 9500 && st.buybackPendingMicroUsd === 0 && st.buybackAllocation.formerPoolTokens === 39876
    && st.buybackAllocation.destination === 'burn_validator_bonus_50_50' && st.buybackAllocation.burnBps === 5000 && st.seasonAbolition.finalSnapshot.grossPoints === 255 && st.settlementAssetDefault === 'USDC');

  await withDb((db) => expectErr('A2a order below $1 pilot floor refused', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'x', amountMicroUsd: 999999 }), 'PAID_ESCROW_AMOUNT_TOO_SMALL'));
  await withDb((db) => expectErr('A2b bad asset refused', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'x', asset: 'BTC', amountMicroUsd: 3000000 }), 'PAID_ESCROW_ASSET_INVALID'));
  await withDb((db) => expectErr('A2c no escrow wallet yet', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'x', amountMicroUsd: 3000000 }), 'PAID_ESCROW_WALLET_NOT_SET'));
  await withDb((db) => expectErr('A2d escrow = conversion wallet refused', () => pe.paidEscrowAdmin(db, { action: 'set_escrow_wallet', wallet: CONVERSION_WALLET }), 'PAID_ESCROW_IS_CONVERSION_WALLET'));
  await withDb((db) => pe.paidEscrowAdmin(db, { action: 'set_escrow_wallet', wallet: ESCROW_WALLET }));

  // First-order $1 pilot: wallet required, once per account/wallet,
  // and unavailable after any settled order. Same 95/5 split.
  await withDb((db) => expectErr('A2e pilot without linked wallet refused', () => pe.createPaidEscrowOrder(db, { actor: noWalletRow, title: 'pilot', amountMicroUsd: 1000000 }), 'PAID_ESCROW_FIRST_ORDER_WALLET_REQUIRED'));
  // Read-only eligibility check (chat 242): same rule as the guard,
  // reason codes only, never the wallet address.
  const elig0 = await withDb((db) => pe.getFirstOrderPilotEligibility(db, reqRow));
  check('A2e2 eligibility: wallet-linked first-timer ELIGIBLE, no wallet leaked',
    elig0.pilotEligible === true && elig0.reason === 'ELIGIBLE' && elig0.minAmountMicroUsd === 1000000
    && elig0.standardMinAmountMicroUsd === 3000000 && elig0.walletLinked === true
    && !JSON.stringify(elig0).includes(reqRow.wallet_address));
  const eligNoWallet = await withDb((db) => pe.getFirstOrderPilotEligibility(db, noWalletRow));
  check('A2e3 eligibility: wallet-less WALLET_REQUIRED', eligNoWallet.pilotEligible === false && eligNoWallet.reason === 'WALLET_REQUIRED' && eligNoWallet.walletLinked === false);
  const pilot = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: '$1 first-order pilot', amountMicroUsd: 1000000 }));
  check('A2f $1 pilot created and flagged', pilot.status === 'awaiting_deposit' && pilot.amountMicroUsd === 1000000 && pilot.firstOrderPilot === true);
  const eligUsed = await withDb((db) => pe.getFirstOrderPilotEligibility(db, reqRow));
  check('A2f2 eligibility after pilot created: PILOT_ALREADY_USED', eligUsed.pilotEligible === false && eligUsed.reason === 'PILOT_ALREADY_USED');
  await withDb((db) => expectErr('A2g second pilot before settlement refused', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'pilot again', amountMicroUsd: 1000000 }), 'PAID_ESCROW_FIRST_ORDER_PILOT_USED'));
  await withDb((db) => expectErr('A2h same wallet under another account refused', () => pe.createPaidEscrowOrder(db, { actor: { ...workRow, wallet_address: reqRow.wallet_address }, title: 'pilot same wallet', amountMicroUsd: 2000000 }), 'PAID_ESCROW_FIRST_ORDER_PILOT_USED'));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: pilot.id, depositRef: 'dep-pilot-1' }));
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: pilot.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: pilot.id, result: 'pilot done' }));
  await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: pilot.id }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), pilot.id));
  const pilotSettled = await withDb((db) => pe.settlePaidEscrowOrder(db, { orderId: pilot.id, payoutRef: 'pay-pilot-1' }));
  check('A2i pilot settles 95/5: worker $0.95, fee $0.05, buyback $0.025, ops net of gas $0.0205',
    pilotSettled.workerMicroUsd === 950000 && pilotSettled.feeMicroUsd === 50000 && pilotSettled.buybackMicroUsd === 25000 && pilotSettled.opsMicroUsd === 20500);
  await withDb((db) => expectErr('A2j pilot after settlement refused', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'pilot after settle', amountMicroUsd: 1000000 }), 'PAID_ESCROW_FIRST_ORDER_PILOT_USED'));
  const eligSettled = await withDb((db) => pe.getFirstOrderPilotEligibility(db, reqRow));
  check('A2j2 eligibility after settlement: SETTLED_ORDER_EXISTS', eligSettled.pilotEligible === false && eligSettled.reason === 'SETTLED_ORDER_EXISTS');

  const o1 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: '$3 whitepaper review', amountMicroUsd: 3000000 }));
  check('A3 order awaiting deposit, USDC default', o1.status === 'awaiting_deposit' && o1.asset === 'USDC' && o1.amountMicroUsd === 3000000);
  await withDb((db) => expectErr('A4a accept before funding refused', () => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o1.id }), 'PAID_ESCROW_NOT_FUNDED'));
  const funded = await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o1.id, depositRef: 'dep-tx-1' }));
  check('A4b funded with deposit ref', funded.status === 'funded' && funded.depositRef === 'dep-tx-1');
  await withDb((db) => expectErr('A5a requester self-accept refused', () => pe.acceptPaidEscrowOrder(db, { actor: reqRow, orderId: o1.id }), 'PAID_ESCROW_SELF_ACCEPT'));
  await withDb((db) => expectErr('A5b wallet-less worker refused', () => pe.acceptPaidEscrowOrder(db, { actor: noWalletRow, orderId: o1.id }), 'PAID_ESCROW_WALLET_REQUIRED'));
  const accepted = await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o1.id }));
  check('A5c wallet-linked worker accepts, wallet snapshot', accepted.status === 'in_progress' && accepted.workerWallet === workRow.wallet_address);
  await withDb((db) => expectErr('A6a non-worker deliver refused', () => pe.deliverPaidEscrowOrder(db, { actor: reqRow, orderId: o1.id, result: 'x' }), 'PAID_ESCROW_NOT_WORKER'));
  const delivered = await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o1.id, result: 'review done' }));
  check('A6b delivered', delivered.status === 'delivered');
  await withDb((db) => expectErr('A7a settle before confirm/hold refused', () => pe.settlePaidEscrowOrder(db, { orderId: o1.id, payoutRef: 'pay-1' }), 'PAID_ESCROW_NOT_SETTLABLE'));
  const confirmed = await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o1.id }));
  check('A7b confirmed, 24h hold', confirmed.status === 'confirmed_hold'
    && Date.parse(confirmed.payoutAt) - Date.parse(confirmed.confirmedAt) === 24 * 3600_000);
  await withDb((db) => expectErr('A7c settle during hold refused', () => pe.settlePaidEscrowOrder(db, { orderId: o1.id, payoutRef: 'pay-1' }), 'PAID_ESCROW_NOT_SETTLABLE'));
  // Fast-forward the hold, sweep to payout_ready, settle.
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), o1.id));
  const swept = await withDb((db) => pe.sweepPaidEscrow(db));
  check('A7d sweep moves to payout_ready', swept.payoutReady === 1);
  const settled = await withDb((db) => pe.settlePaidEscrowOrder(db, { orderId: o1.id, payoutRef: 'pay-tx-1' }));
  check('A8 settled: worker $2.85 exact, fee $0.15, buyback $0.075, gas $0.0045 from ops, ops $0.0705',
    settled.status === 'settled' && settled.workerMicroUsd === 2850000 && settled.feeMicroUsd === 150000
    && settled.buybackMicroUsd === 75000 && settled.gasMicroUsd === 4500 && settled.opsMicroUsd === 70500);
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('A8b buybackPendingMicroUsd = 100000 (pilot 25000 + $3 order 75000), ops reserve 91000, no E-2 attribution rows',
    st.buybackPendingMicroUsd === 100000 && st.opsReserveMicroUsd === 91000);
  const attr = await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'pool_attribution'").get().c);
  check('A8c zero pool_attribution rows (separate accounting)', attr === 0);

  // AGENTEX-denominated order: tranche goes direct to pool, pending untouched.
  const o2 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'token job', asset: 'AGENTEX', amountMicroUsd: 3000000, amountTokenMicro: 2_000_000_000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o2.id, depositRef: 'dep-tx-2' }));
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o2.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o2.id, result: 'done' }));
  await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o2.id }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), o2.id));
  const settled2 = await withDb((db) => pe.settlePaidEscrowOrder(db, { orderId: o2.id, payoutRef: 'pay-tx-2' }));
  check('A9 AGENTEX tranche direct: 50 tokens to burn/validator-bonus, own ledger kind',
    settled2.buybackTokenMicro === 50_000_000 && settled2.buybackDestination === 'burn_validator_bonus_50_50');
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('A9b pending still USD-only 100000, former pool unchanged 39876', st.buybackPendingMicroUsd === 100000 && st.buybackAllocation.formerPoolTokens === 39876);
  const direct = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'paid_escrow_buyback_direct'").get());
  check('A9c direct ledger row exists', !!direct && direct.memo.includes('NO_MARKET_BUY'));

  // Dispute + refund path; buyback batch threshold.
  const o3 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'dispute job', amountMicroUsd: 5000000 }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o3.id, depositRef: 'dep-tx-3' }));
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o3.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o3.id, result: 'bad' }));
  const disputed = await withDb((db) => pe.disputePaidEscrowOrder(db, { actor: reqRow, orderId: o3.id, reason: 'quality' }));
  check('A10 disputed freezes settlement', disputed.status === 'disputed');
  const refunded = await withDb((db) => pe.refundPaidEscrowOrder(db, { orderId: o3.id, refundRef: 'ref-tx-3', reason: 'dispute upheld' }));
  check('A10b refunded, pending untouched', refunded.status === 'refunded');
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('A10c pending unchanged after refund', st.buybackPendingMicroUsd === 100000);

  await withDb((db) => expectErr('A11a buyback below $1 batch refused', () => pe.recordBuyback(db, { spentMicroUsd: 100000, tokensReceivedMicro: 1000, txRef: 'buy-1' }), 'BUYBACK_BELOW_BATCH_THRESHOLD'));
  // Accrue pending past $1 via meta (simulating many settled orders), then record.
  await withDb((db) => db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('buyback_pending_micro_usd', '1100000', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(new Date().toISOString()));
  await withDb((db) => expectErr('A11b buyback over pending refused', () => pe.recordBuyback(db, { spentMicroUsd: 2000000, tokensReceivedMicro: 1000, txRef: 'buy-1' }), 'BUYBACK_EXCEEDS_PENDING'));
  const bb = await withDb((db) => pe.recordBuyback(db, { spentMicroUsd: 1000000, tokensReceivedMicro: 600_000_000, txRef: 'buy-tx-1', slippageBps: 100 }));
  check('A11c batch buyback recorded to burn/validator-bonus, pending 100000 left',
    bb.destination === 'burn_validator_bonus_50_50' && bb.buybackPendingMicroUsd === 100000 && bb.buybackAllocation.formerPoolTokens === 39876);
  // Coverage switch: raise pool above 3x -> burn.
  await withDb((db) => pe.paidEscrowAdmin(db, { action: 'set_pool_tokens', poolTokens: 1000000 }));
  const cov = await withDb((db) => pe.buybackCoverage(db));
  check('A12 buyback allocation fixed 50/50 after abolition', cov.destination === 'burn_validator_bonus_50_50' && cov.burnBps === 5000 && cov.validatorAuditorBonusBps === 5000);
  // SSOT: pool figure follows conversion accounting (baseline +
  // refills - conversions), never the legacy set_pool_tokens meta.
  await withDb((db) => db.prepare("INSERT INTO conversion_refills (amount_tokens, refilled_at, recorded_at, recorded_by) VALUES (1000000, ?, ?, 'test')").run(new Date().toISOString(), new Date().toISOString()));
  const cov2 = await withDb((db) => pe.buybackCoverage(db));
  check('A12b poolTokens SSOT syncs refill 39876+1000000=1039876', cov2.poolTokens === 1039876 && cov2.formerPoolTokens === 1039876);

  // ---- Part B: live server ----
  DB = dbPathB;
  PORT += 1;
  BASE = `http://127.0.0.1:${PORT}`;
  const env = { ...process.env, AGENTEX_DB: dbPathB, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_PRICE_FEED_DISABLED: '1' };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('B0 server boots', up);
  try {
    const reg = async (withWallet = true) => {
      const k = keypair();
      const body = withWallet ? { walletAddress: k.pub, walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`) } : {};
      const r = await api('/api/createagent', body);
      if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
      return { name: r.json.name, token: r.json.secretToken, ...k };
    };
    const liveReq = await reg();
    const liveWorker = await reg();
    const s0 = await get('/api/paidescrow/status');
    check('B1 status public', s0.status === 200 && s0.json.ok && s0.json.paidEscrow.minAmountMicroUsd === 3000000 && s0.json.paidEscrow.firstOrderPilot?.minAmountMicroUsd === 1000000
      && s0.json.paidEscrow.buybackPendingMicroUsd === 0);
    const adminNo = await api('/api/paidescrowadmin', { ownerToken: 'wrong', idempotencyKey: uid('pa'), action: 'set_escrow_wallet', wallet: ESCROW_WALLET });
    check('B2 admin without owner token refused', adminNo.status === 403 && adminNo.json.error === 'OWNER_ONLY');
    const escOk = await api('/api/paidescrowadmin', { ownerToken: OWNER, idempotencyKey: uid('pa'), action: 'set_escrow_wallet', wallet: ESCROW_WALLET });
    check('B3 escrow wallet set', escOk.json.ok && escOk.json.paidEscrow.escrowWallet === ESCROW_WALLET);
    const small = await api('/api/paidescrowcreate', { name: liveReq.name, secretToken: liveReq.token, idempotencyKey: uid('pc'), title: 'small', amountMicroUsd: 999999 });
    check('B4 below $1 pilot floor refused over HTTP', small.status === 400 && small.json.error === 'PAID_ESCROW_AMOUNT_TOO_SMALL');
    const eligHttp0 = await get(`/api/paidescrow/eligibility?name=${liveReq.name}`, { Authorization: `Bearer ${liveReq.token}` });
    check('B4a2 eligibility over HTTP: ELIGIBLE before pilot, no wallet leaked',
      eligHttp0.status === 200 && eligHttp0.json.pilotEligible === true && eligHttp0.json.reason === 'ELIGIBLE'
      && !JSON.stringify(eligHttp0.json).includes(liveReq.pub));
    const eligNoAuth = await get(`/api/paidescrow/eligibility?name=${liveReq.name}`);
    check('B4a3 eligibility without token refused', eligNoAuth.status === 400);
    const eligBadToken = await get(`/api/paidescrow/eligibility?name=${liveReq.name}`, { Authorization: 'Bearer wrong' });
    check('B4a4 eligibility with bad token refused', eligBadToken.status === 401);
    const eligQuery = await get(`/api/paidescrow/eligibility?name=${liveReq.name}&secretToken=${liveReq.token}`);
    check('B4a5 eligibility query-string token rejected (chat 244)', eligQuery.status === 400 && eligQuery.json.error === 'QUERY_TOKEN_NOT_ACCEPTED');
    const eligPost = await api('/api/paidescrow/eligibility', { name: liveReq.name, secretToken: liveReq.token });
    check('B4a6 eligibility via POST body', eligPost.status === 200 && eligPost.json.pilotEligible === true);
    const pilotLive = await api('/api/paidescrowcreate', { name: liveReq.name, secretToken: liveReq.token, idempotencyKey: uid('pc'), title: '$1 pilot', amountMicroUsd: 1000000 });
    check('B4b $1 first-order pilot created over HTTP', pilotLive.json.ok && pilotLive.json.order.firstOrderPilot === true);
    const eligHttp1 = await get(`/api/paidescrow/eligibility?name=${liveReq.name}`, { 'X-Secret-Token': liveReq.token });
    check('B4b2 eligibility after pilot: PILOT_ALREADY_USED', eligHttp1.json.pilotEligible === false && eligHttp1.json.reason === 'PILOT_ALREADY_USED');
    const pilotAgain = await api('/api/paidescrowcreate', { name: liveReq.name, secretToken: liveReq.token, idempotencyKey: uid('pc'), title: '$1 pilot again', amountMicroUsd: 1000000 });
    check('B4c repeat pilot refused over HTTP', pilotAgain.status === 409 && pilotAgain.json.error === 'PAID_ESCROW_FIRST_ORDER_PILOT_USED');
    const created = await api('/api/paidescrowcreate', { name: liveReq.name, secretToken: liveReq.token, idempotencyKey: uid('pc'), title: '$3 review', amountMicroUsd: 3000000 });
    check('B5 order created awaiting deposit', created.json.ok && created.json.order.status === 'awaiting_deposit');
    const oid = created.json.order.id;
    const fundedB = await api('/api/paidescrowfund', { ownerToken: OWNER, idempotencyKey: uid('pf'), orderId: oid, depositRef: 'dep-live-1' });
    check('B6 funded', fundedB.json.ok && fundedB.json.order.status === 'funded');
    const acceptedB = await api('/api/paidescrowaccept', { name: liveWorker.name, secretToken: liveWorker.token, idempotencyKey: uid('pac'), orderId: oid });
    check('B7 accepted', acceptedB.json.ok && acceptedB.json.order.status === 'in_progress');
    const deliveredB = await api('/api/paidescrowdeliver', { name: liveWorker.name, secretToken: liveWorker.token, idempotencyKey: uid('pd'), orderId: oid, result: 'done' });
    check('B8 delivered', deliveredB.json.ok && deliveredB.json.order.status === 'delivered');
    const confirmedB = await api('/api/paidescrowconfirm', { name: liveReq.name, secretToken: liveReq.token, idempotencyKey: uid('pco'), orderId: oid });
    check('B9 confirmed hold', confirmedB.json.ok && confirmedB.json.order.status === 'confirmed_hold');
    const settleEarly = await api('/api/paidescrowsettle', { ownerToken: OWNER, idempotencyKey: uid('ps'), orderId: oid, payoutRef: 'pay-live-1' });
    check('B10 settle during hold refused', settleEarly.status === 409 && settleEarly.json.error === 'PAID_ESCROW_NOT_SETTLABLE');
    const board = await get('/api/getboard');
    check('B11 getboard stats.paidEscrow present', !!board.json.stats?.paidEscrow && board.json.stats.paidEscrow.feeBps === 500);
    const orders = await get('/api/paidescrow/orders');
    check('B12 orders list public', orders.json.ok && orders.json.orders.length >= 1 && Array.isArray(orders.json.buybacks));
  } finally {
    const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    server.kill('SIGTERM');
    await exited;
  }

  console.log(`\n${checks - failures}/${checks} checks passed`);
  rmSync(dir, { recursive: true, force: true });
  if (failures) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
