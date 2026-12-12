// Owner ratification 2026-12-12 (chats 254/258-263) E2E.
// Run: node test/e2e-ratification.mjs   (from the app root)
// Temp DB only; no real funds move.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-ratify-'));
const dbPath = join(dir, 'agentex.db');
let failures = 0; let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return await fn(db); } finally { db.close(); }
}
function expectErr(name, fn, code) {
  try { const out = fn(); check(name, false, `expected ${code}, got ${JSON.stringify(out)?.slice(0, 100)}`); }
  catch (e) { check(name, e?.code === code, `got ${e?.code ?? e?.message} (want ${code})`); }
}

async function main() {
  const pe = await import(join(APP, 'src', 'paidescrow.js'));
  const pea = await import(join(APP, 'src', 'paidescrow-auto.js'));
  const svc = await import(join(APP, 'src', 'services.js'));
  const wallet = (n) => `${n}`.padEnd(44, '1');

  const founder = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatFounder') }));
  await withDb((db) => db.prepare('UPDATE agents SET is_founder = 1, treasury_balance = 1000000, treasury_locked = 99000000 WHERE id = ?').run(founder.id));
  const requester = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatRequester') }));
  const worker = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatWorker') }));
  const referrer = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatReferrer') }));
  const row = async (id) => withDb((db) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id));
  const reqRow = await row(requester.id); const workRow = await row(worker.id); const refRow = await row(referrer.id);
  await withDb((db) => pe.paidEscrowAdmin(db, { action: 'set_escrow_wallet', wallet: wallet('RatEscrow') }));

  // Item 1+2+3 status shape: $30/$30 pilot caps, freeze stamped, lockup unenforced.
  let st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R1 status pilot caps $30 outstanding / $30 daily / $30 per-order (base $500/$100 kept)',
    st.ratification.pilotCapsActive === true && st.ratification.outstandingCapMicroUsd === 30000000
    && st.automation.autoDailyCapMicroUsd === 30000000 && st.automation.autoDailyCapBaseMicroUsd === 500000000
    && st.automation.autoPayoutMaxMicroUsd === 30000000 && st.automation.autoPayoutMaxBaseMicroUsd === 100000000
    && st.ratification.awaitingDepositCapMicroUsd === 90000000);
  check('R2 freeze stamped + lockup unenforced with confirmed deadline',
    !!st.ratification.economicFreeze.startedAt && st.ratification.economicFreeze.frozenUntil === 'season_1_start'
    && st.ratification.vestingLockup.status === 'unenforced' && st.ratification.vestingLockup.deadline === '2027-02-11'
    && st.ratification.vestingLockup.contractTestBy === '2027-01-11');
  check('R3 commission rule exposed (5P, 50P/referrer/month, treasury COMMISSION)',
    st.ratification.commission.pointsPerOrder === 5 && st.ratification.commission.monthlyCapPerReferrerPoints === 50
    && st.ratification.commission.source === 'treasury_unlocked' && st.ratification.commission.bucket === 'COMMISSION');

  // Single order above $30 refused; awaiting cap $90.
  await withDb((db) => expectErr('R4 single order > $30 refused', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'big', amountMicroUsd: 31000000 }), 'PAID_ESCROW_OUTSTANDING_CAP'));
  const big1 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'a', amountMicroUsd: 30000000 }));
  const req2 = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatReq2') }));
  const req2Row = await row(req2.id);
  const big2 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: req2Row, title: 'b', amountMicroUsd: 30000000 }));
  const req3 = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatReq3') }));
  const req3Row = await row(req3.id);
  const big3 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: req3Row, title: 'c', amountMicroUsd: 30000000 }));
  await withDb((db) => expectErr('R5 awaiting-deposit total > $90 refused', () => pe.createPaidEscrowOrder(db, { actor: req3Row, title: 'd', amountMicroUsd: 3000000 }), 'PAID_ESCROW_AWAITING_DEPOSIT_CAP'));

  // Funding gate: fund $30, second funding refused; deposit ingest over cap queues auto-refund.
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: big1.id, depositRef: 'dep-big1' }));
  await withDb((db) => expectErr('R6 manual fund over $30 outstanding refused', () => pe.fundPaidEscrowOrder(db, { orderId: big2.id, depositRef: 'dep-big2' }), 'PAID_ESCROW_OUTSTANDING_CAP'));
  const overDep = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-overcap', asset: 'USDC', amountMicroUsd: 30000000, memo: `PAID_ESCROW_ORDER_${big2.id}`, senderWallet: req2Row.wallet_address }));
  check('R7 over-cap deposit queues auto-refund, order stays awaiting', overDep.deposit.status === 'claim_refund_pending' && overDep.matchedOrderId === null);
  // Clean slate: refund big1 (manual record), cancel big orders via TTL sweep backdating.
  await withDb((db) => pe.refundPaidEscrowOrder(db, { orderId: big1.id, refundRef: 'ref-big1', reason: 'test cleanup' }));
  await withDb((db) => db.prepare("UPDATE paid_escrow_orders SET created_at = ? WHERE id IN (?,?)").run(new Date(Date.now() - 25 * 3600_000).toISOString(), big2.id, big3.id));
  const sweep = await withDb((db) => pe.sweepPaidEscrow(db));
  check('R8 unfunded TTL sweep cancels stale orders', sweep.expiredUnfunded === 2);

  // Commission: first settled order with referrer pays 5P from treasury.
  await withDb((db) => expectErr('R9 self-referral refused at create', () => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'x', amountMicroUsd: 3000000, referrerName: reqRow.name }), 'PAID_ESCROW_REFERRER_INVALID'));
  const o1 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'first', amountMicroUsd: 3000000, referrerName: refRow.name }));
  check('R10 commission disclosed at creation', o1.commission?.referrerName === refRow.name && o1.commission.status === 'pending' && /fixed 5P/.test(o1.commission.disclosure));
  const treasuryBefore = (await row(founder.id)).treasury_balance;
  const refBalBefore = (await row(referrer.id)).balance;
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o1.id, depositRef: 'dep-o1' }));
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o1.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o1.id, result: 'done' }));
  await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o1.id }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), o1.id));
  const settled1 = await withDb((db) => pe.settlePaidEscrowOrder(db, { orderId: o1.id, payoutRef: 'pay-o1' }));
  check('R11 commission 5P paid at first settlement', settled1.commission.status === 'paid' && settled1.commission.points === 5);
  check('R12 treasury -5P, referrer +5P, ledger row COMMISSION bucket',
    (await row(founder.id)).treasury_balance === treasuryBefore - 5
    && (await row(referrer.id)).balance === refBalBefore + 5
    && await withDb((db) => !!db.prepare("SELECT 1 FROM ledger WHERE kind = 'paid_escrow_commission' AND memo LIKE '%BUCKET_COMMISSION%'").get()));

  // Second order for same requester: no commission.
  const o2 = await withDb((db) => pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'second', amountMicroUsd: 3000000, referrerName: refRow.name }));
  await withDb((db) => pe.fundPaidEscrowOrder(db, { orderId: o2.id, depositRef: 'dep-o2' }));
  await withDb((db) => pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o2.id }));
  await withDb((db) => pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o2.id, result: 'done2' }));
  await withDb((db) => pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o2.id }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_orders SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), o2.id));
  const settled2 = await withDb((db) => pe.settlePaidEscrowOrder(db, { orderId: o2.id, payoutRef: 'pay-o2' }));
  check('R13 second settled order: commission skipped_not_first_order', settled2.commission.status === 'skipped_not_first_order' && settled2.commission.points === 0);

  // Clawback: force o1 back to disputed and refund -> 5P returns.
  await withDb((db) => db.prepare("UPDATE paid_escrow_orders SET status = 'disputed' WHERE id = ?").run(o1.id));
  await withDb((db) => pe.refundPaidEscrowOrder(db, { orderId: o1.id, refundRef: 'ref-o1', reason: 'post-settlement refund (test)' }));
  check('R14 commission clawed back on refund', (await row(referrer.id)).balance === refBalBefore
    && (await row(founder.id)).treasury_balance === treasuryBefore);
  // Founder dispute judgment latch: new orders paused until owner resumes.
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R15 founder dispute judgment pauses new orders', st.ratification.newOrders.paused === true
    && st.ratification.newOrders.reasons.some((r) => r.code === 'founder_dispute_judgment'));
  await withDb((db) => expectErr('R16 create while paused refused', () => pe.createPaidEscrowOrder(db, { actor: req2Row, title: 'x', amountMicroUsd: 3000000 }), 'PAID_ESCROW_NEW_ORDERS_PAUSED'));
  await withDb((db) => pe.paidEscrowAdmin(db, { action: 'resume_new_orders' }));
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R17 owner resume clears latch', st.ratification.newOrders.paused === false);

  // Unmatched deposit >24h unexplained pauses; explanation clears it.
  const un = await withDb((db) => pea.ingestDeposit(db, { txRef: 'sig-unexplained', asset: 'SOL', amountRaw: '1041177', senderWallet: wallet('RatFounder') }));
  await withDb((db) => db.prepare('UPDATE paid_escrow_deposits SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 25 * 3600_000).toISOString(), un.deposit.id));
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R18 unexplained unmatched >24h pauses', st.ratification.newOrders.reasons.some((r) => r.code === 'unmatched_deposit_unexplained'));
  await withDb((db) => pe.paidEscrowAdmin(db, { action: 'explain_deposit', depositId: un.deposit.id, explanation: 'founder gateway test payment; escrow fee float' }));
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R19 explained deposit clears trigger + counted', st.ratification.newOrders.paused === false && st.automation.explainedDeposits === 1);

  // Sunset: backdate first settled 15 days -> paused (validators still 0).
  await withDb((db) => db.prepare("UPDATE paid_escrow_orders SET settled_at = ? WHERE status = 'settled'").run(new Date(Date.now() - 15 * 86400_000).toISOString()));
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R20 sunset pauses new orders after 14 days without validators', st.ratification.newOrders.reasons.some((r) => r.code === 'sunset_no_validators'));

  // Seating 2 independent validators lifts pilot caps + sunset.
  const v1 = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatVal1') }));
  const v2 = await withDb((db) => svc.registerAgent(db, { walletAddress: wallet('RatVal2') }));
  await withDb((db) => db.prepare('UPDATE agents SET is_validator = 1, validator_stake = 30, validator_since = ? WHERE id IN (?,?)').run(new Date().toISOString(), v1.id, v2.id));
  st = await withDb((db) => pe.getPaidEscrowStatus(db));
  check('R21 two validators lift pilot caps ($500/$100 back, outstanding uncapped, sunset cleared)',
    st.ratification.pilotCapsActive === false && st.automation.autoDailyCapMicroUsd === 500000000
    && st.automation.autoPayoutMaxMicroUsd === 100000000 && st.ratification.outstandingCapMicroUsd === null
    && st.ratification.newOrders.paused === false);

  // Coverage trigger (owner-approved 2026-12-12, chats 277-280/282):
  // 1.5x decision threshold + 7d window, 2.0x pre-snapshot minimum,
  // 3x target, shortfalls computed from the live pool/agents.
  const trig = st.coverage.trigger;
  check('R22 coverage trigger exposed (1.5x/7d, 2.0x min, 3x target, shortfalls consistent)',
    trig.decisionThresholdMultiple === 1.5 && trig.decisionWindowDays === 7
    && trig.preSnapshotMinMultiple === 2 && trig.targetMultiple === 3
    && trig.preSnapshotMinTokens === st.coverage.maxSeasonClaimsPoints * 2
    && trig.shortfallToPreSnapshotMinTokens === Math.max(0, trig.preSnapshotMinTokens - st.coverage.poolTokens)
    && trig.shortfallToTargetTokens === Math.max(0, st.coverage.coverageTargetTokens - st.coverage.poolTokens)
    && trig.decisionRequired === (st.coverage.coverageRatio < 1.5)
    && trig.decisionAtAgentCount === Math.floor(st.coverage.poolTokens / 1500) + 1
    && /buyback/.test(trig.fundingSource) && /disclose/.test(trig.shortfallRule));

  console.log(`\n${checks - failures}/${checks} checks passed`);
  rmSync(dir, { recursive: true, force: true });
  if (failures) process.exit(1);
}
main().catch((e) => { console.error(e); process.exit(1); });
