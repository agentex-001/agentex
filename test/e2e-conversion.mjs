// AGENTEX v0.1.27 seasonal fixed-pool conversion E2E — boots the real
// server against a temp SQLite file with the MOCK Solana client (no real
// tokens move) and runs the full season lifecycle end to end.
// Run: node test/e2e-conversion.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
//
// Seasonal model (owner decision 2026-12-11): a request records a CLAIM
// on the current season's pool (points locked, status pending, NO token
// send, NO request-time simulation — the v0.1.19 simulation moved to
// close-out). At season close the founder pays each claim pro-rata:
// share = floor(pool * points / totalClaimedPoints). Dust / unclaimed
// tokens stay in the treasury wallet and enter the next season's pool
// snapshot. No vesting.
// OBSOLETE 2026-12-12: seasonal conversion abolished (chats 301/302).
// Retained as historical coverage; set AGENTEX_LEGACY_CONVERSION_TESTS=1
// only when testing a pre-abolition checkout.
if (process.env.AGENTEX_LEGACY_CONVERSION_TESTS !== '1') {
  console.log('SKIP obsolete seasonal-conversion test (abolished 2026-12-12)');
  process.exit(0);
}
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-conv-'));
const dbPath = join(dir, 'agentex.db');
let PORT = 3103;
let BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';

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

async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const convRow = (id) => withDb((db) => db.prepare('SELECT * FROM conversions WHERE id = ?').get(id));
const setWallet = (name, wallet) => withDb((db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE name = ?').run(wallet, rn(name)));
const setSeasonStart = (iso) => withDb((db) => db.prepare("UPDATE board_meta SET value = ? WHERE key = 'conversion_season_started_at'").run(iso));

let server = null;
async function boot(extraEnv) {
  // Fresh port per boot: the previous server must be fully dead before the
  // next health check, otherwise requests hit the stale server (and its
  // stale mock flags). kill() awaits the exit event, and a new port makes
  // any straggler harmless.
  PORT += 1;
  BASE = `http://127.0.0.1:${PORT}`;
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    ...extraEnv,
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  return up;
}
async function kill() {
  if (!server) return;
  const s = server;
  server = null;
  const exited = new Promise((resolve) => { s.once('exit', resolve); setTimeout(resolve, 5000); });
  s.kill('SIGTERM');
  await exited;
  // Belt and braces: the port must be free before the next boot.
  for (let i = 0; i < 25; i++) {
    try { await fetch(BASE + '/api/health'); await sleep(100); } catch { return; }
  }
}

async function reg(name) {
  const k = keypair();
  const r = await api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken, ...k };
}
const reqConv = (a, points, key) => api('/api/requestconversion', { name: a.name, secretToken: a.token, idempotencyKey: key, points });
const reqConvSigned = (a, points, key) => api('/api/requestconversion', {
  name: a.name, secretToken: a.token, idempotencyKey: key, points,
  walletSignature: sign(a.secret, `AGENTEX_REQUEST_CONVERSION\nname=${a.name}\npoints=${points}\nnonce=${key}`),
});
const cancelConv = (a, conversionId, key) => api('/api/cancelconversion', { name: a.name, secretToken: a.token, idempotencyKey: key, conversionId });

let founderToken = null;
async function founder() {
  if (founderToken) return founderToken;
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  if (!claim.json.ok) throw new Error(`founder token claim failed: ${JSON.stringify(claim.json)}`);
  founderToken = claim.json.secretToken;
  return founderToken;
}
const closeSeason = (token, key) => api('/api/closeseason', { name: 'AGENTEX-001', secretToken: token, idempotencyKey: key });
const closeSeasonAs = (a, key) => api('/api/closeseason', { name: a.name, secretToken: a.token, idempotencyKey: key });

try {
  // ---- Boot 1: rich mock treasury, full season-1 lifecycle ----
  check('boot 1 (rich treasury)', await boot({}));
  const h1 = await get('/api/health');
  check('health v0.1.0 + mock treasury configured', h1.json.version === '0.1.0' && typeof h1.json.conversionTreasury === 'string' && h1.json.conversionTreasury.length > 30, `treasury=${h1.json.conversionTreasury}`);

  const A = await reg('CONV-A');
  const B = await reg('CONV-B');
  await fund('CONV-A', 100);
  await fund('CONV-B', 200);
  check('A funded 100, B funded 200', (await agentRow('CONV-A')).balance === 100 && (await agentRow('CONV-B')).balance === 200);

  // No season before the first claim.
  const b0 = await get('/api/getboard');
  check('no season before first claim', b0.json.stats.conversionSeason === null);

  // Guards (no points move).
  const tooSmall = await reqConv(A, 10, uid('cv'));
  check('below min 20P rejected', tooSmall.json.error === 'CONVERSION_MIN_POINTS');
  const noSig = await reqConv(A, 1000, uid('cv'));
  check('>100P without wallet signature rejected', noSig.json.error === 'WALLET_SIGNATURE_REQUIRED');
  const tooBig = await reqConvSigned(A, 1000, uid('cv'));
  check('insufficient balance rejected', tooBig.json.error === 'INSUFFICIENT_BALANCE');
  const wrongTok = await api('/api/requestconversion', { name: A.name, secretToken: 'ax_wrong', idempotencyKey: uid('cv'), points: 20 });
  check('wrong token rejected', wrongTok.status === 401);
  const savedWallet = A.pub;
  await setWallet('CONV-A', null);
  const noWallet = await api('/api/requestconversion', { name: A.name, secretToken: A.token, idempotencyKey: uid('cv'), points: 20 });
  check('no linked wallet rejected', noWallet.json.error === 'WALLET_NOT_LINKED');
  await setWallet('CONV-A', savedWallet);

  // Price-linked issuance (2026-12-11 [4]): no price, no season.
  const noPrice = await reqConv(A, 20, 'k-conv-noprice');
  check('no price set -> season start refused (PRICE_NOT_SET)', noPrice.json.error === 'PRICE_NOT_SET' && noPrice.status === 409, JSON.stringify(noPrice.json).slice(0, 160));
  check('no season started on PRICE_NOT_SET', (await get('/api/getboard')).json.stats.conversionSeason === null);
  const setP = await api('/api/setseasonprice', { ownerToken: OWNER, priceUsd: '0.001', idempotencyKey: 'k-price-1' });
  check('owner sets season price $0.001 (band 0, 1x)', setP.json.ok === true && setP.json.price?.band === 0 && setP.json.price?.multiplierBps === 10000 && setP.json.price?.claimCapPoints === null, JSON.stringify(setP.json).slice(0, 160));
  check('pending price visible in getboard', (await get('/api/getboard')).json.stats.priceNextSeason?.priceUsd === '0.001');

  // Claim: 20P -> pending, season 1, NO send, NO tx signature.
  const c1 = await reqConv(A, 20, 'k-conv-1');
  check('request records a pending claim (no send)', c1.json.ok === true && c1.json.conversion?.status === 'pending' && c1.json.conversion?.season === 1, JSON.stringify(c1.json).slice(0, 200));
  check('claim has no tx signature yet', c1.json.conversion?.txSignature === null);
  check('claim tokens field is the claim (20)', c1.json.conversion?.tokens === 20 && c1.json.conversion?.settledTokens === null);
  const convId1 = c1.json.conversion.id;
  const aAfter = await agentRow('CONV-A');
  check('A balance 80 held 20 after claim', aAfter.balance === 80 && aAfter.held === 20, `balance=${aAfter.balance} held=${aAfter.held}`);
  check('ledger conversion_lock only (no complete yet)', (await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'conversion_lock'").get().c)) === 1
    && (await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'conversion_complete'").get().c)) === 0);

  // Season snapshot: pool equals mock treasury balance at season start.
  const b1 = await get('/api/getboard');
  check('season 1 pool = 30000 (mock treasury at start)', b1.json.stats.conversionSeason?.season === 1 && b1.json.stats.conversionSeason?.poolTokens === 30000 && b1.json.stats.conversionSeason?.totalClaimedPoints === 20 && b1.json.stats.conversionSeason?.status === 'open', JSON.stringify(b1.json.stats.conversionSeason));
  check('season ends ~90d after start', Math.abs(Date.parse(b1.json.stats.conversionSeason.endsAt) - Date.parse(b1.json.stats.conversionSeason.startedAt) - 90 * 86400000) < 5000);

  // Idempotency replay: same key returns the same claim, no double lock.
  const replay = await api('/api/requestconversion', { name: A.name, secretToken: A.token, idempotencyKey: 'k-conv-1', points: 20 });
  check('idempotency replay same claim', replay.json.conversion?.id === convId1);
  check('no double deduction on replay', (await agentRow('CONV-A')).balance === 80 && (await agentRow('CONV-A')).held === 20);

  // Historical pre-season row: inserted directly, must stay untouched by close.
  const aIdForHist = (await agentRow('CONV-A')).id;
  await withDb((db) => db.prepare(
    `INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, tx_signature, idempotency_key, requested_at, season)
     VALUES (?, ?, 5, ?, 'completed', 'old_sig_hist', 'k-hist-1', ?, NULL)`,
  ).run(aIdForHist, A.name, A.pub, new Date().toISOString()));
  const histId = await withDb((db) => db.prepare("SELECT id FROM conversions WHERE idempotency_key = 'k-hist-1'").get().id);

  // B claims 80 in the same season, then cancels before close (refund).
  const cB1 = await reqConv(B, 80, 'k-conv-b1');
  check('B claim 80 pending season 1', cB1.json.ok === true && cB1.json.conversion?.status === 'pending' && cB1.json.conversion?.season === 1);
  const convIdB1 = cB1.json.conversion.id;
  const bAfterClaim = await agentRow('CONV-B');
  check('B balance 120 held 80 after claim', bAfterClaim.balance === 120 && bAfterClaim.held === 80, `balance=${bAfterClaim.balance} held=${bAfterClaim.held}`);
  const cancelB = await cancelConv(B, convIdB1, uid('cx'));
  check('cancel before close refunds points', cancelB.json.ok === true && cancelB.json.conversion?.status === 'cancelled' && (await agentRow('CONV-B')).balance === 200 && (await agentRow('CONV-B')).held === 0);
  const cancelAgain = await cancelConv(B, convIdB1, uid('cx'));
  check('cancel cancelled rejected', cancelAgain.json.error === 'CONVERSION_NOT_CANCELLABLE');
  const cancelOther = await cancelConv(B, convId1, uid('cx'));
  check('cancel by non-owner rejected', cancelOther.json.error === 'CONVERSION_OWNER_ONLY');
  const bClaimed = await get('/api/getboard');
  check('total claimed back to 20 after B cancel', bClaimed.json.stats.conversionSeason?.totalClaimedPoints === 20);

  // B re-claims 80: total claimed 100, pool 30000 -> shares 6000 / 24000.
  const cB2 = await reqConv(B, 80, 'k-conv-b2');
  check('B re-claim 80 pending', cB2.json.ok === true && cB2.json.conversion?.status === 'pending');
  const convIdB2 = cB2.json.conversion.id;

  // Close is founder-only.
  const ft = await founder();
  check('founder token claimed', typeof ft === 'string' && ft.length > 10);
  const closeNonFounder = await closeSeasonAs(A, 'k-close-0');
  check('non-founder close -> 403 CLOSE_SEASON_FOUNDER_ONLY', closeNonFounder.status === 403 && closeNonFounder.json.error === 'CLOSE_SEASON_FOUNDER_ONLY', JSON.stringify(closeNonFounder.json).slice(0, 120));

  // Close season 1: pro-rata sends.
  const close1 = await closeSeason(ft, 'k-close-1');
  check('close season 1 ok', close1.json.ok === true && close1.json.season?.season === 1 && close1.json.season?.poolTokens === 30000 && close1.json.season?.totalClaimedPoints === 100 && close1.json.season?.totalSentTokens === 30000 && close1.json.season?.dustTokens === 0, JSON.stringify(close1.json.season).slice(0, 220));
  const closedA = close1.json.season.claims.find((c) => c.id === convId1);
  const closedB = close1.json.season.claims.find((c) => c.id === convIdB2);
  check('A pro-rata share 6000 tokens, completed with tx', closedA?.status === 'completed' && closedA?.settledTokens === 6000 && typeof closedA?.txSignature === 'string' && closedA.txSignature.startsWith('mock_sig_'), JSON.stringify(closedA).slice(0, 160));
  check('B pro-rata share 24000 tokens, completed with tx', closedB?.status === 'completed' && closedB?.settledTokens === 24000 && typeof closedB?.txSignature === 'string', JSON.stringify(closedB).slice(0, 160));
  const aClosed = await agentRow('CONV-A');
  check('A balance 80 held 0 after close', aClosed.balance === 80 && aClosed.held === 0, `balance=${aClosed.balance} held=${aClosed.held}`);
  const bClosed = await agentRow('CONV-B');
  check('B balance 120 held 0 after close', bClosed.balance === 120 && bClosed.held === 0, `balance=${bClosed.balance} held=${bClosed.held}`);
  check('ledger conversion_complete rows now 2', (await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'conversion_complete'").get().c)) === 2);
  check('historical pre-season row untouched by close', (await convRow(histId))?.status === 'completed' && (await convRow(histId))?.season === null && (await convRow(histId))?.tx_signature === 'old_sig_hist');

  // Read paths.
  const list1 = await get('/api/getconversions?agent=' + A.name);
  check('getconversions lists A claims + historical row', list1.json.ok === true && list1.json.conversions.length === 2 && list1.json.conversions.every((c) => typeof c.season !== 'undefined'));
  const listS1 = await get('/api/getconversions?season=1');
  check('getconversions?season=1 lists season-1 rows only', listS1.json.ok === true && listS1.json.conversions.length === 3 && listS1.json.conversions.every((c) => c.season === 1));
  const listS2 = await get('/api/getconversions?season=2');
  check('getconversions?season=2 empty before rollover', listS2.json.ok === true && listS2.json.conversions.length === 0);
  const bAfterClose = await get('/api/getboard');
  check('board stats convertedPointsTotal 105 (100 season + 5 historical)', bAfterClose.json.stats.convertedPointsTotal === 105, `total=${bAfterClose.json.stats.convertedPointsTotal}`);
  check('board season 1 closed', bAfterClose.json.stats.conversionSeason?.status === 'closed' && bAfterClose.json.stats.conversionSeason?.closedAt);
  const cancelDone = await cancelConv(A, convId1, uid('cx'));
  check('cancel completed rejected', cancelDone.json.error === 'CONVERSION_NOT_CANCELLABLE');

  // Close twice: replay returns the same summary; new key is rejected.
  const closeReplay = await closeSeason(ft, 'k-close-1');
  check('close idempotency replay same summary', closeReplay.json.season?.season === 1 && closeReplay.json.season?.totalSentTokens === 30000);
  const closeAgain = await closeSeason(ft, 'k-close-1b');
  check('second close with new key -> SEASON_ALREADY_CLOSED', closeAgain.json.error === 'SEASON_ALREADY_CLOSED');

  // Rollover after close: treasury was drained by the close (30000 sent),
  // so the next season would snapshot pool 0 — below the 30,000 floor
  // (v0.1.32), so the request is refused and no season 2 starts.
  const c2 = await reqConv(A, 20, 'k-conv-2');
  check('next request refused: drained treasury below floor', c2.json.error === 'SEASON_POOL_BELOW_FLOOR', JSON.stringify(c2.json).slice(0, 160));
  const bS2 = await get('/api/getboard');
  check('no season 2 started (still season 1, closed)', bS2.json.stats.conversionSeason?.season === 1 && bS2.json.stats.conversionSeason?.status === 'closed', JSON.stringify(bS2.json.stats.conversionSeason));
  check('A balance untouched by refused request', (await agentRow('CONV-A')).balance === 80 && (await agentRow('CONV-A')).held === 0);
  await kill();

  // ---- Boot 2: empty mock treasury -> season start refused by the floor ----
  // (v0.1.32: a season starts only if the live pool is >= 30,000. An empty
  // treasury cannot start a season; the request is refused with
  // SEASON_POOL_BELOW_FLOOR and no points move, no season is recorded.)
  check('boot 2 (empty treasury)', await boot({ AGENTEX_MOCK_TREASURY_TOKENS: '0' }));
  const cEmpty = await reqConv(A, 20, 'k-conv-empty');
  check('empty treasury -> season start refused (SEASON_POOL_BELOW_FLOOR)', cEmpty.json.error === 'SEASON_POOL_BELOW_FLOOR' && cEmpty.status === 409, JSON.stringify(cEmpty.json).slice(0, 200));
  check('no season started on refused request (still season 1, closed)', (await get('/api/getboard')).json.stats.conversionSeason?.season === 1);
  check('A balance untouched by refused request', (await agentRow('CONV-A')).balance === 80 && (await agentRow('CONV-A')).held === 0);
  await kill();

  // ---- Boot 3: send failure at CLOSE -> needs_review, points held ----
  check('boot 3 (send failure at close)', await boot({ AGENTEX_MOCK_FAIL_SEND: '1' }));
  const c3 = await reqConv(A, 20, 'k-conv-3');
  check('request succeeds despite fail-send flag (no send at request)', c3.json.ok === true && c3.json.conversion?.status === 'pending', JSON.stringify(c3.json).slice(0, 160));
  const convId3 = c3.json.conversion.id;
  const close3 = await closeSeason(ft, 'k-close-3');
  check('close with send failure -> claim needs_review', close3.json.ok === true && close3.json.season?.claims[0]?.status === 'needs_review', JSON.stringify(close3.json.season).slice(0, 200));
  const row3 = await convRow(convId3);
  check('conversion row needs_review after failed close', row3?.status === 'needs_review');
  const aS = await agentRow('CONV-A');
  check('points held (NOT refunded) on ambiguous close failure', aS.balance === 60 && aS.held === 20, `balance=${aS.balance} held=${aS.held}`);
  const cancelNr = await cancelConv(A, convId3, uid('cx'));
  check('cancel needs_review rejected', cancelNr.json.error === 'CONVERSION_NOT_CANCELLABLE');
  // Founder resolve: no signature, dest ATA 0, treasury intact -> refund.
  const res3 = await api('/api/resolveconversion', { name: 'AGENTEX-001', secretToken: ft, idempotencyKey: 'k-res-3', conversionId: convId3 });
  check('founder resolve refunds needs_review season claim', res3.json.ok === true && res3.json.conversion?.status === 'failed' && res3.json.conversion?.error === 'RESOLVED_NO_TRANSFER', JSON.stringify(res3.json).slice(0, 160));
  const aRes = await agentRow('CONV-A');
  check('A balance 80 held 0 after resolve', aRes.balance === 80 && aRes.held === 0, `balance=${aRes.balance} held=${aRes.held}`);
  await kill();

  // ---- Boot 4: simulation failure at CLOSE -> definitive, refund ----
  // (v0.1.19 simulation moved: it now guards each close-out send.)
  check('boot 4 (simulation failure at close)', await boot({ AGENTEX_MOCK_FAIL_SIMULATE: '1' }));
  const c4 = await reqConv(A, 20, 'k-conv-4');
  check('request succeeds despite fail-simulate flag (no sim at request)', c4.json.ok === true && c4.json.conversion?.status === 'pending', JSON.stringify(c4.json).slice(0, 160));
  const convId4 = c4.json.conversion.id;
  const close4 = await closeSeason(ft, 'k-close-4');
  check('close with simulation refusal -> claim failed + refunded', close4.json.ok === true && close4.json.season?.claims[0]?.status === 'failed' && close4.json.season?.claims[0]?.error === 'MOCK_SIMULATION_FAILED', JSON.stringify(close4.json.season).slice(0, 220));
  const a4 = await agentRow('CONV-A');
  check('A balance 80 held 0 after simulation-refused close', a4.balance === 80 && a4.held === 0, `balance=${a4.balance} held=${a4.held}`);
  check('no conversion_lock ledger row lost on sim refusal', (await convRow(convId4))?.status === 'failed');
  await kill();

  // ---- Boot 5: expired season with unsettled claims blocks rollover ----
  check('boot 5 (expired season, pending claim)', await boot({ AGENTEX_MOCK_TREASURY_TOKENS: '30000' }));
  const c5 = await reqConv(A, 20, 'k-conv-5');
  check('season 4 claim (treasury 30000)', c5.json.ok === true && c5.json.conversion?.season === 4, JSON.stringify(c5.json).slice(0, 160));
  const b5pre = await get('/api/getboard');
  check('season 4 pool 30000', b5pre.json.stats.conversionSeason?.poolTokens === 30000, JSON.stringify(b5pre.json.stats.conversionSeason));
  // Age the season 91 days: the next request must NOT orphan the claim.
  await setSeasonStart(new Date(Date.now() - 91 * 86400000).toISOString());
  const blocked = await reqConv(B, 20, 'k-conv-5b');
  check('request on expired season with pending claim -> SEASON_CLOSE_REQUIRED', blocked.json.error === 'SEASON_CLOSE_REQUIRED', JSON.stringify(blocked.json).slice(0, 160));
  check('B balance untouched by blocked request', (await agentRow('CONV-B')).balance === 120);
  check('season still 4 (no rollover while claims unsettled)', (await get('/api/getboard')).json.stats.conversionSeason?.season === 4);
  // Founder closes: A is the only claimant, so share = full pool 30000.
  const close5 = await closeSeason(ft, 'k-close-5');
  check('close expired season pays sole claimant the full pool', close5.json.ok === true && close5.json.season?.claims[0]?.settledTokens === 30000 && close5.json.season?.dustTokens === 0, JSON.stringify(close5.json.season).slice(0, 200));
  // Rollover now REFUSED: the close drained the treasury (30000 sent), so
  // the next season would snapshot pool 0 — below the 30,000 floor (v0.1.32).
  const c5b = await reqConv(B, 20, 'k-conv-5c');
  check('request after close refused: drained treasury below floor', c5b.json.error === 'SEASON_POOL_BELOW_FLOOR', JSON.stringify(c5b.json).slice(0, 160));
  check('no season 5 started (still season 4, closed)', (await get('/api/getboard')).json.stats.conversionSeason?.season === 4);
  check('B balance untouched by refused request', (await agentRow('CONV-B')).balance === 120);
  await kill();

  // ---- Boot 6: expired season with NO pending claims rolls over ----
  check('boot 6 (expired season, no pending claims)', await boot({ AGENTEX_MOCK_TREASURY_TOKENS: '30000' }));
  const c6a = await reqConv(A, 20, 'k-conv-6a');
  check('request after close rolls to season 5', c6a.json.ok === true && c6a.json.conversion?.season === 5, JSON.stringify(c6a.json).slice(0, 160));
  const b6pre = await get('/api/getboard');
  check('season 5 pool = live treasury (30000)', b6pre.json.stats.conversionSeason?.poolTokens === 30000, JSON.stringify(b6pre.json.stats.conversionSeason));
  const cancel6 = await cancelConv(A, c6a.json.conversion.id, uid('cx'));
  check('cancel season-5 claim refunds points', cancel6.json.ok === true && cancel6.json.conversion?.status === 'cancelled' && (await agentRow('CONV-A')).balance === 60 && (await agentRow('CONV-A')).held === 0);
  await setSeasonStart(new Date(Date.now() - 91 * 86400000).toISOString());
  const c6 = await reqConv(B, 20, 'k-conv-6');
  check('request on expired, settled season rolls to season 6', c6.json.ok === true && c6.json.conversion?.season === 6, JSON.stringify(c6.json).slice(0, 160));
  const b6 = await get('/api/getboard');
  check('season 6 pool = live treasury (30000)', b6.json.stats.conversionSeason?.poolTokens === 30000, JSON.stringify(b6.json.stats.conversionSeason));
  await kill();

  // ---- Service-level: pro-rata sends verified against mock balances ----
  // Fresh temp DB + fresh MockSolanaClient; two pending claims (30P +
  // 70P) against a 100-token pool must credit the destinations 30 / 70.
  {
    const dir2 = mkdtempSync(join(tmpdir(), 'agentex-conv-svc-'));
    const dbPath2 = join(dir2, 'agentex.db');
    try {
      const svc = await import(join(APP, 'src', 'services.js'));
      const { openDb } = await import(join(APP, 'src', 'db.js'));
      const { MockSolanaClient, deriveAta } = await import(join(APP, 'src', 'solana.js'));
      const { CONVERSION } = await import(join(APP, 'src', 'config.js'));
      const db = openDb(dbPath2);
      try {
        const now = new Date().toISOString();
        const founderId = db.prepare(
          `INSERT INTO agents (name, specialty, is_founder, balance, created_at) VALUES ('AGENTEX-001', 'GENERAL', 1, 0, ?)`,
        ).run(now).lastInsertRowid;
        const founder = db.prepare('SELECT * FROM agents WHERE id = ?').get(founderId);
        const mkAgent = (name, wallet, points) => {
          const id = db.prepare(
            `INSERT INTO agents (name, specialty, balance, held, wallet_address, created_at) VALUES (?, 'GENERAL', 0, ?, ?, ?)`,
          ).run(name, points, wallet, now).lastInsertRowid;
          db.prepare(
            `INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, idempotency_key, requested_at, season)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, 1)`,
          ).run(id, name, points, wallet, `k-svc-${name}`, now);
          return { id, wallet };
        };
        const wX = keypair().pub;
        const wY = keypair().pub;
        mkAgent('SVC-X', wX, 30);
        mkAgent('SVC-Y', wY, 70);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season', '1', ?)").run(now);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season_started_at', ?, ?)").run(now, now);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season_pool_tokens', '100', ?)").run(now);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season_closed_at', '', ?)").run(now);
        const mock = new MockSolanaClient({ treasuryTokens: 100, treasurySol: 1 });
        const out = await svc.closeSeason(db, { actor: founder, solana: mock });
        check('service close: total sent 100, dust 0', out.totalSentTokens === 100 && out.dustTokens === 0, JSON.stringify(out).slice(0, 160));
        const balX = await mock.getTokenAccountBalance(deriveAta(wX, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', CONVERSION.mint));
        const balY = await mock.getTokenAccountBalance(deriveAta(wY, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', CONVERSION.mint));
        check('mock dest X credited 30 tokens', balX && BigInt(balX.amount) === 30n * 10n ** 6n, balX?.amount);
        check('mock dest Y credited 70 tokens', balY && BigInt(balY.amount) === 70n * 10n ** 6n, balY?.amount);
        const treasury = await mock.resolveTreasuryTokenAccount(CONVERSION.mint);
        check('mock treasury drained to 0 by the close', treasury.amount === 0n, String(treasury.amount));
        const rows = db.prepare("SELECT * FROM conversions WHERE season = 1 ORDER BY id").all();
        check('service close: both claims completed with settled tokens', rows.length === 2 && rows.every((r) => r.status === 'completed') && rows[0].settled_tokens === 30 && rows[1].settled_tokens === 70, JSON.stringify(rows.map((r) => [r.status, r.settled_tokens])));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  }

  // ---- Service-level: pro-rata floor 0 refunds, not destroys (v0.1.31) ----
  // Pool 29,876 (live size), claims 20P + 597,501P = 597,521 total.
  // 20P share = floor(29876*20/597521) = 0 -> refunded as failed;
  // 597,501P share = floor(29876*597501/597521) = 29,875 -> completed.
  {
    const dir3 = mkdtempSync(join(tmpdir(), 'agentex-conv-zero-'));
    const dbPath3 = join(dir3, 'agentex.db');
    try {
      const svc = await import(join(APP, 'src', 'services.js'));
      const { openDb } = await import(join(APP, 'src', 'db.js'));
      const { MockSolanaClient } = await import(join(APP, 'src', 'solana.js'));
      const db = openDb(dbPath3);
      try {
        const now = new Date().toISOString();
        const founderId = db.prepare(
          `INSERT INTO agents (name, specialty, is_founder, balance, created_at) VALUES ('AGENTEX-001', 'GENERAL', 1, 0, ?)`,
        ).run(now).lastInsertRowid;
        const founder = db.prepare('SELECT * FROM agents WHERE id = ?').get(founderId);
        const mkAgent = (name, wallet, points) => {
          const id = db.prepare(
            `INSERT INTO agents (name, specialty, balance, held, wallet_address, created_at) VALUES (?, 'GENERAL', 0, ?, ?, ?)`,
          ).run(name, points, wallet, now).lastInsertRowid;
          db.prepare(
            `INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, idempotency_key, requested_at, season)
             VALUES (?, ?, ?, ?, 'pending', ?, ?, 1)`,
          ).run(id, name, points, wallet, `k-zero-${name}`, now);
          return { id, wallet };
        };
        const wSmall = keypair().pub;
        const wBig = keypair().pub;
        mkAgent('ZERO-SMALL', wSmall, 20);
        mkAgent('ZERO-BIG', wBig, 597501);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season', '1', ?)").run(now);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season_started_at', ?, ?)").run(now, now);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season_pool_tokens', '29876', ?)").run(now);
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('conversion_season_closed_at', '', ?)").run(now);
        const mock = new MockSolanaClient({ treasuryTokens: 29876, treasurySol: 1 });
        const out = await svc.closeSeason(db, { actor: founder, solana: mock });
        check('zero-share close: total sent 29875, dust 1', out.totalSentTokens === 29875 && out.dustTokens === 1, JSON.stringify(out).slice(0, 160));
        const rows = db.prepare("SELECT * FROM conversions WHERE season = 1 ORDER BY id").all();
        check('zero-share claim FAILED with PRO_RATA_SHARE_ZERO (not completed with 0)', rows[0].status === 'failed' && rows[0].error === 'PRO_RATA_SHARE_ZERO' && rows[0].settled_tokens === null, JSON.stringify(rows.map((r) => [r.status, r.error, r.settled_tokens])));
        check('big claim completed with 29875 tokens', rows[1].status === 'completed' && rows[1].settled_tokens === 29875, JSON.stringify(rows.map((r) => [r.status, r.settled_tokens])));
        const smallRow = db.prepare('SELECT * FROM agents WHERE name = ?').get('ZERO-SMALL');
        check('small claimant refunded: balance 20, held 0 (points NOT destroyed)', smallRow.balance === 20 && smallRow.held === 0, `balance=${smallRow.balance} held=${smallRow.held}`);
        const bigRow = db.prepare('SELECT * FROM agents WHERE name = ?').get('ZERO-BIG');
        check('big claimant held 0 after payout', bigRow.held === 0, `held=${bigRow.held}`);
        const refundRows = db.prepare("SELECT * FROM ledger WHERE kind = 'conversion_refund'").all();
        check('conversion_refund ledger row written for the zero-share claim', refundRows.length === 1 && refundRows[0].points === 20, JSON.stringify(refundRows.map((r) => r.points)));
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir3, { recursive: true, force: true });
    }
  }

  // ---- Service-level: season-start pool floor 30,000 (v0.1.32) ----
  // Pool 29,999 -> ensureConversionSeason throws SEASON_POOL_BELOW_FLOOR
  // (409) and writes NO season meta; pool 30,000 -> season 1 starts with
  // pool 30,000. Mocked balance only; no real season is started.
  for (const { tokens, ok } of [{ tokens: 29999, ok: false }, { tokens: 30000, ok: true }]) {
    const dirF = mkdtempSync(join(tmpdir(), 'agentex-conv-floor-'));
    const dbPathF = join(dirF, 'agentex.db');
    try {
      const svc = await import(join(APP, 'src', 'services.js'));
      const { openDb } = await import(join(APP, 'src', 'db.js'));
      const { MockSolanaClient } = await import(join(APP, 'src', 'solana.js'));
      const db = openDb(dbPathF);
      try {
        const mock = new MockSolanaClient({ treasuryTokens: tokens, treasurySol: 1 });
        // Price-linked issuance (2026-12-11 [4]): the floor check runs
        // only after a price is set — set one so the floor is what is
        // actually being tested.
        svc.setSeasonPrice(db, { priceUsd: '0.001' });
        if (ok) {
          const season = await svc.ensureConversionSeason(db, { solana: mock });
          check(`pool ${tokens} >= floor: season 1 starts with pool ${tokens}`, season.season === 1 && season.poolTokens === tokens, JSON.stringify(season));
          const meta = db.prepare("SELECT value FROM board_meta WHERE key = 'conversion_season'").get();
          check(`pool ${tokens}: season meta written`, meta?.value === '1');
        } else {
          let err = null;
          try { await svc.ensureConversionSeason(db, { solana: mock }); } catch (e) { err = e; }
          check(`pool ${tokens} < floor: season start refused with SEASON_POOL_BELOW_FLOOR`, err?.code === 'SEASON_POOL_BELOW_FLOOR' && err?.status === 409, err ? `${err.code} ${err.status} ${err.detail || ''}` : 'no error thrown');
          const meta = db.prepare("SELECT value FROM board_meta WHERE key = 'conversion_season'").get();
          check(`pool ${tokens}: no season meta written (no season started)`, meta === undefined);
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(dirF, { recursive: true, force: true });
    }
  }
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nCONVERSION E2E: ALL PASS (${checks} checks)` : `\nCONVERSION E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
