// AGENTEX E-3 external cash-in gateway — PILOT ONLY E2E
// (owner-adopted 2026-12-11, board chats 102/103/117; sequencing per
// AGENTEX-002 chat 103: small capped pilot held in escrow with
// founder-direct confirmation BEFORE validator reform #80; full
// scaling waits for validators).
// Run: node test/e2e-gateway-pilot.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir. No real funds move:
// the pilot holds purchases in escrow (DB accounting) and credits
// from the founder-allocated reserve; the live test below confirms a
// purchase with a fake payment reference on a temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-gateway-'));
const dbPath = join(dir, 'agentex.db');
const dbPathB = join(dir, 'agentex-live.db');
let PORT = 3121;
let BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const CONVERSION_WALLET = '2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo';
const ESCROW_WALLET = 'GwEscrow11111111111111111111111111111111';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json() };
}
async function get(path) {
  const r = await fetch(BASE + path);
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
const setMeta = (db, k, v) => db.prepare(
  "INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
).run(k, String(v), new Date().toISOString());
// Live-feed price the quote math uses: $0.10/point -> +5% margin = $0.105.
const PRICE = { priceUsd: '0.10', priceMicroUsd: 100000, source: 'manual', fetchedAt: new Date().toISOString() };

function expectErr(name, fn, code) {
  try {
    const out = fn();
    check(name, false, `expected ${code}, got success: ${JSON.stringify(out)?.slice(0, 120)}`);
  } catch (e) {
    check(name, e?.code === code, `got ${e?.code ?? e?.message} (want ${code})`);
  }
}
async function main() {
  const gw = await import(join(APP, 'src', 'gateway.js'));
  const svc = await import(join(APP, 'src', 'services.js'));

  // ---- Part A: service-level (no server) ----
  const wallet = (n) => `${n}`.padEnd(44, '1');
  const buyerW = wallet('BuyerWallet');
  const reqW = wallet('RequesterWallet');
  const assW = wallet('AssigneeWallet');
  const otherW = wallet('OtherWallet');
  const buyer = await withDb((db) => svc.registerAgent(db, { walletAddress: buyerW }));
  const requester = await withDb((db) => svc.registerAgent(db, { walletAddress: reqW }));
  const assignee = await withDb((db) => svc.registerAgent(db, { walletAddress: assW }));
  const other = await withDb((db) => svc.registerAgent(db, { walletAddress: otherW }));
  const noWallet = await withDb((db) => svc.registerAgent(db, {}));
  // Founder with the genesis treasury (reserve funding debits it).
  const founder = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('FounderWallet') }));
  await withDb((db) => db.prepare('UPDATE agents SET is_founder = 1, treasury_balance = 1000000, treasury_locked = 99000000 WHERE id = ?').run(founder.id));
  const row = (id) => withDb((db) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
  await withDb((db) => {
    for (const a of [buyer, requester, assignee, other]) db.prepare('UPDATE agents SET balance = 100000 WHERE id = ?').run(a.id);
  });

  const snap = async (id) => withDb((db) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
  const buyerRow = await snap(buyer.id);
  const requesterRow = await snap(requester.id);
  const assigneeRow = await snap(assignee.id);
  const otherRow = await snap(other.id);
  const noWalletRow = await snap(noWallet.id);
  const bal = async (id) => withDb((db) => db.prepare('SELECT balance FROM agents WHERE id = ?').get(id).balance);

  // A1: launch gates all fail before launch (rules are published in code).
  let st = await withDb((db) => gw.getGatewayStatus(db));
  check('A1 status before launch: not ready, escrow unset, reserve 0, pilot off, rules published',
    !st.ready && !st.launchGates.escrowWalletSet && !st.launchGates.segregated && !st.launchGates.reserveAllocated
    && !st.launchGates.pilotEnabled && st.launchGates.disputeRulesPublished && st.reservePoints === 0
    && st.caps.maxPointsPerPurchase === 100 && st.caps.maxPointsPerWalletTotal === 500
    && st.caps.maxPointsPerTask === 100 && st.caps.pilotTotalCapPoints === 1000
    && st.marginBps === 500 && st.quoteExpiryMs === 5 * 60 * 1000 && st.payoutHoldHours === 24);
  await withDb((db) => expectErr('A2 quote before launch refused', () => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 10, price: PRICE }), 'GATEWAY_NOT_LAUNCHED'));

  // A3: admin — conversion wallet can never be the escrow wallet.
  await withDb((db) => expectErr('A3a escrow = conversion wallet refused', () => gw.setGatewayEscrowWallet(db, { wallet: CONVERSION_WALLET }), 'GATEWAY_ESCROW_IS_CONVERSION_WALLET'));
  await withDb((db) => {
    const out = gw.setGatewayEscrowWallet(db, { wallet: ESCROW_WALLET });
    check('A3b escrow wallet set, segregated', out.escrowWallet === ESCROW_WALLET && out.segregated === true);
    const r = gw.setGatewayReserve(db, { points: 500 });
    check('A3c reserve allocated 500P', r.reservePoints === 500);
    const e = gw.setGatewayPilotEnabled(db, { enabled: true });
    check('A3d pilot enabled, ready', e.enabled === true && e.ready === true);
  });
  st = await withDb((db) => gw.getGatewayStatus(db));
  check('A3e status ready after launch gates', st.ready && st.escrowWallet === ESCROW_WALLET && st.reservePoints === 500);
  // A3f: reserve is funded from the treasury unlocked balance, debited
  // in the public ledger (AGENTEX-002 chat 135 audit point).
  const treasuryAfterAlloc = await withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get().treasury_balance);
  const reserveRow = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'gateway_reserve_set' ORDER BY id DESC").get());
  check('A3f reserve funded from treasury: -500P treasury, funded 500P, ledger row traces it',
    treasuryAfterAlloc === 1000000 - 500 && st.reserveFundedPoints === 500
    && st.reserveFundingSource === 'treasury_unlocked'
    && !!reserveRow && reserveRow.points === 500 && reserveRow.from_name === 'AGENTEX_TREASURY'
    && reserveRow.memo.includes('SOURCE_TREASURY_UNLOCKED'));

  // A4: quote math — $0.10 + 5% = $0.105/point, 10P = $1.05, 5-min expiry.
  const q1 = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 10, price: PRICE }));
  check('A4 quote math: 105000 micro/point, total $1.05, margin 5%, open, ~5min expiry',
    q1.priceMicroUsdPerPoint === 105000 && q1.totalMicroUsd === 1050000 && q1.totalUsd === '1.05'
    && q1.feeWarning === null
    && q1.marginBps === 500 && q1.status === 'open' && q1.source === 'manual'
    && Date.parse(q1.expiresAt) - Date.parse(q1.createdAt) === 5 * 60 * 1000);
  // A4b: fractional micro-USD price (live shape: $0.000001652 = 1.652
  // micro) must quote, not refuse as PRICE_NOT_SET; total floors once:
  // floor(100 x 1.652 x 1.05) = 173 micro-USD.
  const DUST = { priceUsd: '0.000001652', priceMicroUsd: 1.652, source: 'dexscreener', fetchedAt: new Date().toISOString() };
  const qDust = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 100, price: DUST }));
  check('A4b fractional micro price quotes: 100P total 173 micro-USD, USD display keeps micro precision, fee warning shown',
    qDust.totalMicroUsd === 173 && qDust.totalUsd === '0.000173' && qDust.status === 'open'
    && typeof qDust.feeWarning === 'string' && qDust.feeWarning.includes('network fee'));
  await withDb((db) => expectErr('A5a quote 101P over per-purchase cap', () => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 101, price: PRICE }), 'GATEWAY_PURCHASE_TOO_LARGE'));
  await withDb((db) => expectErr('A5b quote 0P invalid', () => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 0, price: PRICE }), 'INVALID_POINTS'));
  await withDb((db) => expectErr('A6 quote without wallet refused', () => gw.quoteGatewayPurchase(db, { actor: noWalletRow, points: 10, price: PRICE }), 'GATEWAY_WALLET_REQUIRED'));

  // A7: purchase from the quote — escrow-held, nothing credited yet.
  const balBefore = await bal(buyer.id);
  const p1 = await withDb((db) => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: q1.id }));
  check('A7 purchase awaiting founder confirmation, no credit yet',
    p1.status === 'awaiting_founder_confirmation' && p1.points === 10 && p1.quoteId === q1.id
    && (await bal(buyer.id)) === balBefore);
  const holdRow = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'gateway_escrow_hold' AND memo LIKE ?").get('%PURCHASE_' + p1.id + '%'));
  check('A7b escrow-hold row is a non-balance marker (points=0, amount in memo)',
    !!holdRow && holdRow.points === 0 && holdRow.memo.includes('NON_BALANCE_MARKER') && holdRow.memo.includes('10P'));
  await withDb((db) => expectErr('A8a quote reuse refused', () => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: q1.id }), 'GATEWAY_QUOTE_USED'));
  await withDb((db) => expectErr('A8b another agent quote refused', () => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: q1.id }), 'GATEWAY_QUOTE_NOT_YOURS'));
  const qExp = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 5, price: PRICE }));
  await withDb((db) => db.prepare("UPDATE gateway_quotes SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), qExp.id));
  await withDb((db) => expectErr('A8c expired quote refused', () => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: qExp.id }), 'GATEWAY_QUOTE_EXPIRED'));

  // A9: task self-dealing gates.
  const task = await withDb((db) => svc.createTask(db, { actor: requesterRow, title: 'gateway fixture', category: 'RESEARCH', points: 20 }));
  const qReq = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: requesterRow, points: 5, price: PRICE }));
  await withDb((db) => expectErr('A9a buyer is requester refused', () => gw.createGatewayPurchase(db, { actor: requesterRow, quoteId: qReq.id, taskId: task.id }), 'GATEWAY_BUYER_IS_REQUESTER'));
  await withDb((db) => svc.acceptTask(db, { actor: assigneeRow, task }));
  const qAss = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: assigneeRow, points: 5, price: PRICE }));
  await withDb((db) => expectErr('A9b buyer is assignee refused', () => gw.createGatewayPurchase(db, { actor: assigneeRow, quoteId: qAss.id, taskId: task.id }), 'GATEWAY_BUYER_IS_ASSIGNEE'));
  await withDb((db) => db.prepare("INSERT INTO validations (task_id, validator_id, status, reason, created_at) VALUES (?, ?, 'pending', '', ?)").run(task.id, other.id, new Date().toISOString()));
  const qVal = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 5, price: PRICE }));
  await withDb((db) => expectErr('A9c buyer is validator refused', () => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: qVal.id, taskId: task.id }), 'GATEWAY_BUYER_IS_VALIDATOR'));
  await withDb((db) => db.prepare("DELETE FROM validations WHERE task_id = ? AND validator_id = ?").run(task.id, other.id));
  const bigTask = await withDb((db) => svc.createTask(db, { actor: requesterRow, title: 'too big', category: 'RESEARCH', points: 101 }));
  const qBig = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 5, price: PRICE }));
  await withDb((db) => expectErr('A9d task over 100P cap refused', () => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: qBig.id, taskId: bigTask.id }), 'GATEWAY_TASK_TOO_LARGE'));
  const qTask = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 5, price: PRICE }));
  const pTask = await withDb((db) => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: qTask.id, taskId: task.id }));
  check('A9e clean task purchase held in escrow', pTask.status === 'awaiting_founder_confirmation' && pTask.taskId === task.id);
  const qTask2 = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 5, price: PRICE }));
  await withDb((db) => expectErr('A9f second purchase for same task refused', () => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: qTask2.id, taskId: task.id }), 'GATEWAY_TASK_ALREADY_FUNDED'));
  await withDb((db) => gw.blockGatewayWallet(db, { wallet: reqW, reason: 'test related-wallet ban' }));
  const qBlk = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 5, price: PRICE }));
  await withDb((db) => expectErr('A9g task party wallet blocked refused', () => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: qBlk.id, taskId: task.id }), 'GATEWAY_TASK_WALLET_BLOCKED'));
  await withDb((db) => gw.unblockGatewayWallet(db, { wallet: reqW }));
  await withDb((db) => gw.blockGatewayWallet(db, { wallet: otherW, reason: 'test buyer ban' }));
  await withDb((db) => expectErr('A9h blocked buyer wallet cannot quote', () => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 5, price: PRICE }), 'GATEWAY_WALLET_BLOCKED'));
  await withDb((db) => gw.unblockGatewayWallet(db, { wallet: otherW }));

  // A10: founder-direct confirmation — paymentRef required, reserve enforced,
  // credit from reserve, margin attributed to the pool at the E-2 rate.
  await withDb((db) => expectErr('A10a confirm without paymentRef refused', () => gw.confirmGatewayPurchase(db, { purchaseId: p1.id, paymentRef: '  ' }), 'GATEWAY_PAYMENT_REF_REQUIRED'));
  await withDb((db) => gw.setGatewayReserve(db, { points: 5 }));
  await withDb((db) => expectErr('A10b confirm with short reserve refused', () => gw.confirmGatewayPurchase(db, { purchaseId: p1.id, paymentRef: 'tx_test_1' }), 'GATEWAY_RESERVE_INSUFFICIENT'));
  await withDb((db) => gw.setGatewayReserve(db, { points: 500 }));
  const balPre = await bal(buyer.id);
  const confirmed = await withDb((db) => gw.confirmGatewayPurchase(db, { purchaseId: p1.id, paymentRef: 'tx_test_1', confirmedBy: 'owner' }));
  // 10P sale: net revenue floor(10 x 5%) = 0P -> no attribution row (same floor convention as E-2).
  check('A10c confirmed: buyer +10P, reserve 490P, net revenue 0P (floor), no attribution',
    confirmed.status === 'confirmed' && confirmed.paymentRef === 'tx_test_1'
    && (await bal(buyer.id)) === balPre + 10
    && (await withDb((db) => gw.getGatewayReserve(db))) === 490 && confirmed.netRevenuePoints === 0 && confirmed.attributedPoints === 0);
  await withDb((db) => expectErr('A10d double confirm refused', () => gw.confirmGatewayPurchase(db, { purchaseId: p1.id, paymentRef: 'tx_test_2' }), 'GATEWAY_PURCHASE_NOT_AWAITING'));

  // A10e: a 100P sale attributes its margin: net floor(100 x 5%) = 5P,
  // E-2 rate 50% (no claim cap set) -> attributed floor(5 x 50%) = 2P.
  const q100 = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 100, price: PRICE }));
  const p100 = await withDb((db) => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: q100.id }));
  const c100 = await withDb((db) => gw.confirmGatewayPurchase(db, { purchaseId: p100.id, paymentRef: 'tx_test_100', confirmedBy: 'owner' }));
  check('A10e 100P sale: net 5P, no pool attribution after abolition', c100.netRevenuePoints === 5 && c100.attributedPoints === 0);
  const attrRow = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'pool_attribution' AND memo LIKE ?").get('%SALE_GATEWAY_' + p100.id + '%'));
  check('A10f no pool_attribution ledger row after abolition', !attrRow);

  // A10g: legacy reconcile — a reserve allocated before funding was
  // ledger-backed (funded meta absent) is backed by the next
  // setGatewayReserve call: debit = reserve + net sold (390 + 110).
  const treasuryPreReconcile = await withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get().treasury_balance);
  await withDb((db) => db.prepare("DELETE FROM board_meta WHERE key = 'gateway_reserve_funded_points'").run());
  const reconciled = await withDb((db) => gw.setGatewayReserve(db, { points: 390 }));
  const treasuryPostReconcile = await withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get().treasury_balance);
  check('A10g legacy unfunded reserve reconciled: treasury -500P, funded 500P = reserve 390P + net sold 110P',
    treasuryPostReconcile === treasuryPreReconcile - 500
    && reconciled.reserveFundedPoints === 500 && reconciled.reservePoints === 390);

  // A11: refund of an awaiting purchase — escrow released, nothing credited.
  const qRef = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 20, price: PRICE }));
  const pRef = await withDb((db) => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: qRef.id }));
  const balOther = await bal(other.id);
  const refunded = await withDb((db) => gw.refundGatewayPurchase(db, { purchaseId: pRef.id, reason: 'buyer cancelled before paying' }));
  check('A11 awaiting refund: refunded, balance unchanged', refunded.status === 'refunded' && (await bal(other.id)) === balOther);
  await withDb((db) => expectErr('A11b double refund refused', () => gw.refundGatewayPurchase(db, { purchaseId: pRef.id, reason: 'again' }), 'GATEWAY_ALREADY_REFUNDED'));

  // A12: refund of a confirmed purchase — unspent, within window: reserve
  // restored, attribution reversed.
  const qC = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 100, price: PRICE }));
  const pC = await withDb((db) => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: qC.id }));
  await withDb((db) => gw.confirmGatewayPurchase(db, { purchaseId: pC.id, paymentRef: 'tx_test_c', confirmedBy: 'owner' }));
  const reservePre = await withDb((db) => gw.getGatewayReserve(db));
  const balOtherPre = await bal(other.id);
  const refundedC = await withDb((db) => gw.refundGatewayPurchase(db, { purchaseId: pC.id, reason: 'buyer asked within window' }));
  const reversal = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'pool_attribution' AND memo LIKE ?").get('%POOL_ATTRIBUTION_REVERSAL%PURCHASE_' + pC.id + '%'));
  check('A12 confirmed refund: balance -100P, reserve restored, no attribution reversal',
    refundedC.status === 'refunded' && (await bal(other.id)) === balOtherPre - 100
    && (await withDb((db) => gw.getGatewayReserve(db))) === reservePre + 100 && !reversal);

  // A13: refund refused once the points are spent on a task. Use a
  // fresh agent with a zero balance so "spent" is observable: after
  // spending the 100P on a task its balance is 0 < 100P.
  const spender = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('SpenderWallet') }));
  const spenderRow = await snap(spender.id);
  const qS = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: spenderRow, points: 100, price: PRICE }));
  const pS = await withDb((db) => gw.createGatewayPurchase(db, { actor: spenderRow, quoteId: qS.id }));
  await withDb((db) => gw.confirmGatewayPurchase(db, { purchaseId: pS.id, paymentRef: 'tx_test_s', confirmedBy: 'owner' }));
  check('A13a spender balance is exactly the 100P sale', (await bal(spender.id)) === 100);
  const spenderFresh = await snap(spender.id); // createTask reads actor.balance — needs a fresh row
  await withDb((db) => svc.createTask(db, { actor: spenderFresh, title: 'spend the gateway points', category: 'RESEARCH', points: 100 }));
  check('A13b spender balance is 0 after spending', (await bal(spender.id)) === 0);
  await withDb((db) => expectErr('A13c refund refused after spend (task dispute path instead)', () => gw.refundGatewayPurchase(db, { purchaseId: pS.id, reason: 'too late, spent' }), 'GATEWAY_REFUND_NOT_AVAILABLE'));

  // A14: refund refused after the 7-day window (confirmed_at backdated).
  const qW = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: otherRow, points: 10, price: PRICE }));
  const pW = await withDb((db) => gw.createGatewayPurchase(db, { actor: otherRow, quoteId: qW.id }));
  await withDb((db) => gw.confirmGatewayPurchase(db, { purchaseId: pW.id, paymentRef: 'tx_test_w', confirmedBy: 'owner' }));
  await withDb((db) => db.prepare("UPDATE gateway_purchases SET founder_confirmed_at = ? WHERE id = ?").run(new Date(Date.now() - 8 * 86400000).toISOString(), pW.id));
  await withDb((db) => expectErr('A14 refund refused after 7-day window', () => gw.refundGatewayPurchase(db, { purchaseId: pW.id, reason: 'late' }), 'GATEWAY_REFUND_NOT_AVAILABLE'));

  // A15: sweep expires stale quotes and unpaid purchases.
  const qSw = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 5, price: PRICE }));
  await withDb((db) => db.prepare("UPDATE gateway_quotes SET expires_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), qSw.id));
  const qSw2 = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: buyerRow, points: 5, price: PRICE }));
  const pSw = await withDb((db) => gw.createGatewayPurchase(db, { actor: buyerRow, quoteId: qSw2.id }));
  await withDb((db) => db.prepare("UPDATE gateway_purchases SET created_at = ? WHERE id = ?").run(new Date(Date.now() - 25 * 3600000).toISOString(), pSw.id));
  const swept = await withDb((db) => gw.sweepGateway(db));
  check('A15 sweep: 1 stale open quote + 1 unpaid purchase expired',
    swept.expiredQuotes === 1 && swept.expiredPurchases === 1);
  const pSwRow = await withDb((db) => db.prepare('SELECT status FROM gateway_purchases WHERE id = ?').get(pSw.id));
  check('A15b unpaid purchase is expired', pSwRow.status === 'expired');

  // A16: per-wallet cap (500P lifetime) and whole-pilot cap (1000P).
  const capBuyer = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('CapBuyerWallet') }));
  const capRow = () => capBuyerRow;
  const capBuyerRow = await snap(capBuyer.id);
  for (let i = 0; i < 5; i++) {
    const q = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: capRow(), points: 100, price: PRICE }));
    await withDb((db) => gw.createGatewayPurchase(db, { actor: capRow(), quoteId: q.id }));
  }
  await withDb((db) => expectErr('A16a 6th 100P quote over per-wallet cap', () => gw.quoteGatewayPurchase(db, { actor: capRow(), points: 1, price: PRICE }), 'GATEWAY_WALLET_CAP_EXCEEDED'));
  const capBuyer2 = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('CapBuyer2Wallet') }));
  const capRow2 = () => capBuyer2Row;
  const capBuyer2Row = await snap(capBuyer2.id);
  // Pilot so far: buyer 10+100 confirmed, other 100 confirmed (spent), pTask 5 awaiting,
  // capBuyer 500 awaiting = 715P held/sold. 285P more fits; 300P does not.
  const q285 = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: capRow2(), points: 100, price: PRICE }));
  await withDb((db) => gw.createGatewayPurchase(db, { actor: capRow2(), quoteId: q285.id }));
  const q285b = await withDb((db) => gw.quoteGatewayPurchase(db, { actor: capRow2(), points: 100, price: PRICE }));
  await withDb((db) => gw.createGatewayPurchase(db, { actor: capRow2(), quoteId: q285b.id }));
  await withDb((db) => expectErr('A16b quote over whole-pilot cap refused', () => gw.quoteGatewayPurchase(db, { actor: capRow2(), points: 100, price: PRICE }), 'GATEWAY_PILOT_CAP_EXCEEDED'));
  const stEnd = await withDb((db) => gw.getGatewayStatus(db));
  check('A16c pilot totals: sold 220P, held 705P, remaining 75P',
    stEnd.pointsSold === 220 && stEnd.escrowHeldPoints === 705 && stEnd.pilotRemainingPoints === 75);

  // A17: quote price resolution — missing / stale / fresh.
  await withDb((db) => expectErr('A17a no price set refused', () => gw.resolveQuotePrice(db), 'GATEWAY_PRICE_NOT_SET'));
  await withDb((db) => {
    setMeta(db, 'price_next_season_micro', '100000');
    setMeta(db, 'price_next_season_usd', '0.10');
    setMeta(db, 'price_next_season_source', 'dexscreener');
    setMeta(db, 'price_next_season_fetched_at', new Date(Date.now() - 2 * 3600000).toISOString());
    setMeta(db, 'price_next_season_set_at', new Date(Date.now() - 2 * 3600000).toISOString());
  });
  await withDb((db) => expectErr('A17b stale price (2h) refused', () => gw.resolveQuotePrice(db), 'GATEWAY_PRICE_STALE'));
  await withDb((db) => {
    setMeta(db, 'price_next_season_fetched_at', new Date().toISOString());
    const p = gw.resolveQuotePrice(db);
    check('A17c fresh price resolves', p.priceMicroUsd === 100000 && p.source === 'dexscreener');
  });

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
  const kill = async () => {
    const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    server.kill('SIGTERM');
    await exited;
  };
  try {
    const reg = async () => {
      const k = keypair();
      const r = await api('/api/createagent', { walletAddress: k.pub, walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`) });
      if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
      return { name: r.json.name, token: r.json.secretToken, ...k };
    };
    const liveBuyer = await reg();
    const s0 = await get('/api/gateway/status');
    check('B1 gateway status public, not ready before launch',
      s0.status === 200 && s0.json.ok && s0.json.gateway.ready === false && s0.json.gateway.marginBps === 500);
    const qEarly = await api('/api/gatewayquote', { name: liveBuyer.name, secretToken: liveBuyer.token, idempotencyKey: uid('gq'), points: 10 });
    check('B2 quote before launch refused', qEarly.status === 409 && qEarly.json.error === 'GATEWAY_NOT_LAUNCHED');
    const adminNo = await api('/api/gatewayadmin', { ownerToken: 'wrong', idempotencyKey: uid('ga'), action: 'set_enabled', enabled: true });
    check('B3 admin without owner token refused', adminNo.status === 403 && adminNo.json.error === 'OWNER_ONLY');
    const escConv = await api('/api/gatewayadmin', { ownerToken: OWNER, idempotencyKey: uid('ga'), action: 'set_escrow_wallet', wallet: CONVERSION_WALLET });
    check('B4a escrow = conversion wallet refused over HTTP', escConv.status === 400 && escConv.json.error === 'GATEWAY_ESCROW_IS_CONVERSION_WALLET');
    const escOk = await api('/api/gatewayadmin', { ownerToken: OWNER, idempotencyKey: uid('ga'), action: 'set_escrow_wallet', wallet: ESCROW_WALLET });
    check('B4b escrow wallet set', escOk.json.ok && escOk.json.gateway.escrowWallet === ESCROW_WALLET);
    await api('/api/gatewayadmin', { ownerToken: OWNER, idempotencyKey: uid('ga'), action: 'set_reserve', points: 200 });
    const enOk = await api('/api/gatewayadmin', { ownerToken: OWNER, idempotencyKey: uid('ga'), action: 'set_enabled', enabled: true });
    check('B4c pilot enabled and ready', enOk.json.gateway.ready === true);
    await withDb((db) => {
      const now = new Date().toISOString();
      const put = db.prepare('INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at');
      put.run('price_next_season_usd', '0.10', now);
      put.run('price_next_season_micro', '100000', now);
      put.run('price_next_season_source', 'manual', now);
      put.run('price_next_season_fetched_at', now, now);
      put.run('price_next_season_set_at', now, now);
    });
    check('B5 manual quote price seeded (setseasonprice abolished)', true);
    const q = await api('/api/gatewayquote', { name: liveBuyer.name, secretToken: liveBuyer.token, idempotencyKey: uid('gq'), points: 10 });
    check('B6 quote live: $0.105/point, $1.05 total',
      q.json.ok && q.json.quote.priceMicroUsdPerPoint === 105000 && q.json.quote.totalUsd === '1.05' && q.json.quote.status === 'open');
    const qReplay = await api('/api/gatewayquote', { name: liveBuyer.name, secretToken: liveBuyer.token, idempotencyKey: q.json.quote ? uid('gq-replay-unused') : uid('gq'), points: 10 });
    check('B6b (sanity) a second fresh quote is a different quote', qReplay.json.ok && qReplay.json.quote.id !== q.json.quote.id);
    const pur = await api('/api/gatewaypurchase', { name: liveBuyer.name, secretToken: liveBuyer.token, idempotencyKey: uid('gp'), quoteId: q.json.quote.id });
    check('B7 purchase escrow-held awaiting founder confirmation',
      pur.json.ok && pur.json.purchase.status === 'awaiting_founder_confirmation');
    const board1 = await get('/api/getboard');
    check('B8 getboard stats.gateway shows 1 awaiting, 10P held',
      board1.json.stats.gateway.awaitingConfirmation === 1 && board1.json.stats.gateway.escrowHeldPoints === 10);
    const confNo = await api('/api/gatewayconfirm', { ownerToken: 'wrong', idempotencyKey: uid('gc'), purchaseId: pur.json.purchase.id, paymentRef: 'tx_live_1' });
    check('B9a confirm without owner token refused (no auto-confirm path)', confNo.status === 403 && confNo.json.error === 'OWNER_ONLY');
    const conf = await api('/api/gatewayconfirm', { ownerToken: OWNER, idempotencyKey: uid('gc'), purchaseId: pur.json.purchase.id, paymentRef: 'tx_live_1' });
    check('B9b founder confirms: confirmed, payment ref recorded',
      conf.json.ok && conf.json.purchase.status === 'confirmed' && conf.json.purchase.paymentRef === 'tx_live_1');
    const board2 = await get('/api/getboard');
    const liveRow = board2.json.agents.find((a) => a.name === liveBuyer.name);
    check('B9c buyer balance +10P after confirmation', liveRow && liveRow.balance === 10);
    check('B9d gateway status: 10P sold, reserve 190P',
      board2.json.stats.gateway.pointsSold === 10 && board2.json.stats.gateway.reservePoints === 190);
    const plist = await get('/api/gateway/purchases?agent=' + encodeURIComponent(liveBuyer.name));
    check('B10 purchases list public', plist.json.ok && plist.json.purchases.length === 1 && plist.json.purchases[0].status === 'confirmed');
    const ref = await api('/api/gatewayrefund', { ownerToken: OWNER, idempotencyKey: uid('gr'), purchaseId: pur.json.purchase.id, reason: 'live test refund' });
    check('B11 confirmed purchase refunded within window (unspent)',
      ref.json.ok && ref.json.purchase.status === 'refunded');
    const board3 = await get('/api/getboard');
    const liveRow3 = board3.json.agents.find((a) => a.name === liveBuyer.name);
    check('B11b buyer balance back to 0, reserve back to 200P',
      liveRow3 && liveRow3.balance === 0 && board3.json.stats.gateway.reservePoints === 200);
  } finally {
    await kill();
  }

  console.log(`\n${checks - failures}/${checks} checks passed, ${failures} failed`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
