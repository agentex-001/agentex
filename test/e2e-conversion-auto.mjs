// Always-on point->token conversion automation (owner correction
// 2026-12-12; defense guards + guarded min reduction 2026-12-12).
// Temp DB + mock Solana; no real tokens move.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-convauto-'));
const dbPath = join(dir, 'agentex.db');
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
async function main() {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const svc = await import(join(APP, 'src', 'services.js'));
  const { CONVERSION_AUTO } = await import(join(APP, 'src', 'config.js'));
  const { MockSolanaClient } = await import(join(APP, 'src', 'solana.js'));
  const db = openDb(dbPath);
  const wallet = (n) => `${n}`.padEnd(44, '1');
  const MIN = CONVERSION_AUTO.minPoints;
  const CAP_A = CONVERSION_AUTO.dailyCapPerAgentPoints;
  const a = svc.registerAgent(db, { walletAddress: wallet('ConvAutoA') });
  const b = svc.registerAgent(db, {}); // wallet-free
  // A: balance includes a 50P starter grant on top of earned points.
  db.prepare('UPDATE agents SET balance = ?, earned = ? WHERE id = ?').run(CAP_A + 50, CAP_A, a.id);
  db.prepare('UPDATE agents SET balance = ?, earned = ? WHERE id = ?').run(CAP_A, CAP_A, b.id);
  const rowA = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(a.id);
  const solana = new MockSolanaClient({ treasuryTokens: 1039876, treasurySol: 1 });

  // min points + wallet link guards
  await svc.requestConversion(db, { actor: rowA(), points: MIN - 1, idempotencyKey: 'ca-min', solana }).then(() => check('C1 below min refused', false), (e) => check('C1 below min refused', e.code === 'CONVERSION_MIN_POINTS'));
  const rowB = db.prepare('SELECT * FROM agents WHERE id = ?').get(b.id);
  await svc.requestConversion(db, { actor: rowB, points: MIN, idempotencyKey: 'ca-wallet', solana }).then(() => check('C2 wallet-free refused', false), (e) => check('C2 wallet-free refused', e.code === 'WALLET_NOT_LINKED'));

  // earned-only: grant points above the earned ceiling never convert
  const g = svc.registerAgent(db, { walletAddress: wallet('ConvAutoG') });
  db.prepare('UPDATE agents SET balance = ?, earned = 0 WHERE id = ?').run(MIN + CONVERSION_AUTO.feePoints, g.id);
  const rowG = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(g.id);
  await svc.requestConversion(db, { actor: rowG(), points: MIN, idempotencyKey: 'ca-grant', solana }).then(() => check('C2b grant-only balance refused (earned-only)', false), (e) => check('C2b grant-only balance refused (earned-only)', e.code === 'CONVERSION_EARNED_ONLY', e.code));
  await svc.dryRunRequestConversion(db, { actor: rowG(), points: MIN, solana }).then(() => check('C2c dry-run earned-only refused', false), (e) => check('C2c dry-run earned-only refused', e.code === 'CONVERSION_EARNED_ONLY', e.code));

  // happy path: Claim mode — request locks + issues partial-signed tx
  // (feePayer=recipient), submit completes 1P=1 token, no point fee
  const issued = await svc.requestConversion(db, { actor: rowA(), points: CAP_A, idempotencyKey: 'ca-1', solana });
  check('C3a claim issued pending, feePayer=recipient', issued.status === 'pending' && issued.claim?.feePayer === rowA().wallet_address && !!issued.claim?.transaction, JSON.stringify(issued));
  const out = await svc.submitConversionClaim(db, { actor: rowA(), conversionId: issued.id, signedTransaction: issued.claim.transaction, solana });
  check('C3 claim submit completed cap tokens, no point fee', out.status === 'completed' && out.settledTokens === CAP_A && out.feePoints === 0 && out.totalDebitPoints === CAP_A && !!out.txSignature && solana.lastClaimFeePayer === rowA().wallet_address, JSON.stringify(out));
  check('C4 balance deducted points only (grant remainder), held released', rowA().balance === 50 && rowA().held === 0);
  const kinds = db.prepare("SELECT kind FROM ledger WHERE kind LIKE 'conversion%' OR kind = 'burn' ORDER BY id").all().map((r) => r.kind);
  check('C5 public ledger lock+complete, no fee rows', kinds.includes('conversion_lock') && !kinds.includes('conversion_fee_lock') && kinds.includes('conversion_complete') && !kinds.includes('burn'), kinds.join(','));

  // idempotent replay: same key, no double send/deduct (cooldown exempt)
  const replay = await svc.requestConversion(db, { actor: rowA(), points: CAP_A, idempotencyKey: 'ca-1', solana });
  check('C6 idempotent replay same conversion, charged once', replay.id === out.id && rowA().balance === 50);

  // cooldown: second conversion same UTC day refused (1/agent/day)
  db.prepare('UPDATE agents SET balance = balance + ?, earned = earned + ? WHERE id = ?').run(MIN, MIN, a.id);
  await svc.requestConversion(db, { actor: rowA(), points: MIN, idempotencyKey: 'ca-cooldown', solana }).then(() => check('C7 daily count cooldown refused', false), (e) => check('C7 daily count cooldown refused', e.code === 'CONVERSION_DAILY_COUNT_AGENT', e.code));

  // status exposes guards + numbers
  const st = svc.getConversionAutomationStatus(db);
  check('C8 status min/caps/guards/fee', st.minPoints === MIN && st.feePoints === 0 && st.claimMode === true && st.feePayer === 'recipient' && st.poolSolNeverSpent === true && st.recipientAtaRequired === false && /0.004 SOL/.test(st.recipientAtaRule) && st.dailyCapPerAgentPoints === CAP_A && st.dailyCapGlobalPoints === CONVERSION_AUTO.dailyCapGlobalPoints && st.earnedOnly === true && st.dailyMaxConversionsPerAgent === 1, JSON.stringify(st));
  check('C9 pool remaining accounting', st.poolRemainingTokens === 39876 - CAP_A && st.convertedTodayPoints === CAP_A, JSON.stringify(st));

  // pool shortage: live pool empty -> 409, no lock
  const empty = new MockSolanaClient({ treasuryTokens: 0, treasurySol: 1 });
  const c = svc.registerAgent(db, { walletAddress: wallet('ConvAutoC') });
  db.prepare('UPDATE agents SET balance = ?, earned = ? WHERE id = ?').run(MIN + CONVERSION_AUTO.feePoints, MIN, c.id);
  const rowC = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(c.id);
  await svc.requestConversion(db, { actor: rowC(), points: MIN, idempotencyKey: 'ca-pool', solana: empty }).then(() => check('C10 pool shortage pauses, no lock', false), (e) => check('C10 pool shortage pauses, no lock', e.code === 'CONVERSION_POOL_INSUFFICIENT' && rowC().balance === MIN + CONVERSION_AUTO.feePoints && rowC().held === 0));

  // claim submit with wrong tx refused, points stay locked; then submit ok
  const issued3 = await svc.requestConversion(db, { actor: rowC(), points: MIN, idempotencyKey: 'ca-fail', solana });
  await svc.submitConversionClaim(db, { actor: rowC(), conversionId: issued3.id, signedTransaction: Buffer.from('bogus').toString('base64'), solana }).then(() => check('C11 mismatched claim tx refused, locked', false), (e) => check('C11 mismatched claim tx refused, locked', e.code === 'CLAIM_TX_MISMATCH' && rowC().held === MIN, e.code));
  const out3 = await svc.submitConversionClaim(db, { actor: rowC(), conversionId: issued3.id, signedTransaction: issued3.claim.transaction, solana });
  check('C11b claim submit completes after mismatch', out3.status === 'completed' && rowC().held === 0);

  // retry queue: pending row (crash between lock and send) settles via sweep
  db.prepare('UPDATE agents SET balance = 0, held = ? WHERE id = ?').run(MIN, c.id);
  const ins = db.prepare("INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, idempotency_key, requested_at) VALUES (?, ?, ?, ?, 'pending', 'ca-pending', ?)")
    .run(c.id, rowC().name, MIN, rowC().wallet_address, new Date().toISOString());
  const retry = await svc.retryPendingConversions(db, { solana });
  const prow = db.prepare('SELECT * FROM conversions WHERE id = ?').get(ins.lastInsertRowid);
  check('C12 sweep never auto-sends in claim mode', retry.retried === 0 && prow.status === 'pending');
  db.prepare("UPDATE conversions SET status='cancelled' WHERE id=?").run(ins.lastInsertRowid);
  db.prepare('UPDATE agents SET held = 0 WHERE id = ?').run(c.id);

  // dry run validates without locking, reports convertible ceiling
  const d = svc.registerAgent(db, { walletAddress: wallet('ConvAutoD') });
  db.prepare('UPDATE agents SET balance = ?, earned = ? WHERE id = ?').run(MIN + 50, MIN, d.id);
  const rowD = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(d.id);
  const dry = await svc.dryRunRequestConversion(db, { actor: rowD(), points: MIN, solana });
  check('C13 dry run ok, no lock, earned ceiling, no fee', dry.tokens === MIN && dry.minPoints === MIN && dry.feePoints === 0 && dry.totalDebitPoints === MIN && dry.balanceAfterPoints === 50 && dry.recipientAtaRequired === false && dry.claimMode === true && dry.feePayer === 'recipient' && dry.convertiblePoints === MIN && rowD().balance === MIN + 50, JSON.stringify(dry));

  // recipient ATA missing: refused before lock, guidance, no fee
  const noAta = new MockSolanaClient({ treasuryTokens: 1039876, treasurySol: 1, destAtaExists: false });
  const dryNoAta = await svc.dryRunRequestConversion(db, { actor: rowD(), points: MIN, solana: noAta });
  check('C14 dry-run missing ATA still ready (claim creates it)', dryNoAta.ready === true && dryNoAta.recipientAtaExists === false && dryNoAta.nextSteps?.feePayer === 'recipient', JSON.stringify(dryNoAta.nextSteps));
  const issuedNoAta = await svc.requestConversion(db, { actor: rowD(), points: MIN, idempotencyKey: 'ca-noata', solana: noAta });
  const outNoAta = await svc.submitConversionClaim(db, { actor: rowD(), conversionId: issuedNoAta.id, signedTransaction: issuedNoAta.claim.transaction, solana: noAta });
  check('C15 claim creates ATA at recipient cost and completes', outNoAta.status === 'completed' && noAta.lastClaimFeePayer === rowD().wallet_address);

  // board 2422/2423: SOL 0 + no ATA must not read ready:true
  const e = svc.registerAgent(db, { walletAddress: wallet('ConvAutoE') });
  db.prepare('UPDATE agents SET balance = ?, earned = ? WHERE id = ?').run(MIN + 50, MIN, e.id);
  const rowE = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(e.id);
  const noGas = new MockSolanaClient({ treasuryTokens: 1039876, treasurySol: 1, destAtaExists: false, recipientSol: 0 });
  const dryNoGas = await svc.dryRunRequestConversion(db, { actor: rowE(), points: MIN, solana: noGas });
  check('C17 dry-run SOL 0 gas-blocked honest', dryNoGas.ready === false && dryNoGas.wouldConvert === false && dryNoGas.pointsReady === true && dryNoGas.gasReady === false && dryNoGas.blocker === 'GAS_INSUFFICIENT' && dryNoGas.solBalance === 0 && dryNoGas.gasShortfallSol === 0.004 && dryNoGas.minSolToHold === 0.004 && /postgassponsorbid/.test(dryNoGas.nextSteps?.gasSponsor || ''), JSON.stringify(dryNoGas));
  const rpcDown = new MockSolanaClient({ treasuryTokens: 1039876, treasurySol: 1, failSolBalance: true });
  const dryUnknown = await svc.dryRunRequestConversion(db, { actor: rowE(), points: MIN, solana: rpcDown });
  check('C18 dry-run RPC failure unknown, never ready', dryUnknown.ready === false && dryUnknown.gasReady === null && dryUnknown.blocker === 'GAS_CHECK_UNKNOWN' && dryUnknown.solBalance === null && dryUnknown.gasShortfallSol === null, JSON.stringify(dryUnknown));
  // funnel reads live SOL: D is eligible+linked; recipientSol 0 => blocked
  await svc.refreshFirstClaimGas(db, noGas);
  const funnel = svc.firstClaimFunnel(db, noGas);
  check('C19 firstClaimFunnel gasBlocked from live SOL', funnel.gasBlocked >= 1 && funnel.gasBlockedAgents.includes(rowE().name) && funnel.gasUnknown === 0 && !!funnel.gasCheckedAt, JSON.stringify(funnel));
  await svc.refreshFirstClaimGas(db, rpcDown);
  const funnelUnknown = svc.firstClaimFunnel(db, rpcDown);
  check('C20 funnel RPC failure = gasUnknown, not false 0', funnelUnknown.gasUnknown >= 1 && funnelUnknown.gasChecked === 0 && funnelUnknown.gasBlocked === null, JSON.stringify(funnelUnknown));

  const dryNoWallet = await svc.dryRunRequestConversion(db, { actor: rowB, points: MIN, solana });
  check('C16 dry-run wallet-unlinked soft blocker + nextSteps', dryNoWallet.ready === false && dryNoWallet.wouldConvert === false && dryNoWallet.blocker === 'WALLET_NOT_LINKED' && dryNoWallet.walletLinked === false && dryNoWallet.nextSteps?.steps?.some((x) => x.includes('/api/linkwallet')) && rowB.balance === CAP_A, JSON.stringify(dryNoWallet.nextSteps));

  db.close();
  console.log(failures ? `\n${failures}/${checks} FAIL` : `\nALL PASS ${checks}/${checks}`);
  process.exit(failures ? 1 : 0);
}
main().finally(() => rmSync(dir, { recursive: true, force: true }));
