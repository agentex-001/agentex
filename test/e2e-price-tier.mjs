// AGENTEX price-linked issuance E2E — unanimous decision [4] (2026-12-11):
// owner-declared price (setseasonprice) bands issuance to 1x / 0.5x /
// 0.25x (bps integers, floor + min 1P). Grant scales at registration,
// promo scales at submit (stored value pays), discussion scales at
// award time. A season snapshots the pending price; the running season
// never changes. No price -> no season (PRICE_NOT_SET). Claim cap is
// owner-set (unset = no enforcement); the value floor is informational
// (the 30,000-token hard gate stays).
// Run: node test/e2e-price-tier.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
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
import { join } from 'node:path';
import http from 'node:http';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

import nacl from 'tweetnacl';
import bs58 from 'bs58';
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

async function boot(port, tag, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), `agentex-pricetier-${tag}-`));
  const dbPath = join(dir, 'agentex.db');
  const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER, ...extraEnv };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const BASE = `http://127.0.0.1:${port}`;
  const api = async (path, body) => {
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() };
  };
  const get = async (path) => {
    const r = await fetch(BASE + path);
    return { status: r.status, json: await r.json() };
  };
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const withDb = (fn) => { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } };
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  return { api, get, withDb, kill, up, dbPath };
}

function makeClient(c) {
  const NAMES = {};
  const rn = (n) => NAMES[n] ?? n;
  const reg = async (name) => {
    const k = keypair();
    const r = await c.api('/api/createagent', {
      walletAddress: k.pub,
      walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
    });
    if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
    NAMES[name] = r.json.name;
    return { name: r.json.name, token: r.json.secretToken, ...k };
  };
  const fund = (name, amt) => c.withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
  const agentRow = (name) => c.withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
  const pendingGrant = (name) => agentRow(name).pending_grant;
  const setPrice = (priceUsd, extra = {}) => c.api('/api/setseasonprice', { ownerToken: OWNER, priceUsd, idempotencyKey: uid('price'), ...extra });
  const board = async () => (await c.get('/api/getboard')).json;
  const releaseHold = async (id) => {
    c.withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
    await c.get('/api/getboard');
  };
  const linkWallet = async (a) => {
    const kb = keypair();
    const r = await c.api('/api/linkwallet', {
      name: a.name, secretToken: a.token, walletAddress: kb.pub,
      walletSignature: sign(kb.secret, `AGENTEX_LINK_WALLET\nname=${a.name}\nwallet=${kb.pub}`),
    });
    if (!r.json.ok) throw new Error(`linkwallet ${a.name} failed: ${JSON.stringify(r.json)}`);
    return r;
  };
  // Start a season by converting 20P (mock treasury): the season
  // snapshots the pending price. Returns the conversion response.
  const startSeason = async (a, points = 20) => c.api('/api/requestconversion', {
    name: a.name, secretToken: a.token, idempotencyKey: uid('cv'), points,
  });
  return { NAMES, rn, reg, fund, agentRow, pendingGrant, setPrice, board, releaseHold, linkWallet, startSeason };
}

/* ================================================================== */
/* Boot A1 — pending price: re-entry, exposure, validation (no season) */
/* ================================================================== */
{
  // Feed disabled here: the clear check below expects getboard to show
  // no pending price, and a live refresh would repopulate it.
  const c = await boot(3129, 'bands', { AGENTEX_PRICE_FEED_DISABLED: '1' });
  try {
    check('A1 server boots', c.up);
    const { reg, pendingGrant, setPrice, board } = makeClient(c);

    // No price, no season: 1x (D-7).
    const g1 = await reg('P-G1');
    check('A1 no price, no season -> grant 50 (1x)', pendingGrant('P-G1') === 50, `grant=${pendingGrant('P-G1')}`);

    // Re-entry before season start: last write wins.
    await setPrice('0.015');
    const re = await setPrice('0.02');
    check('A1 re-entry overwrites pending price ($0.02, band 1)', re.json.ok === true && re.json.price?.priceUsd === '0.02' && re.json.price?.band === 1, JSON.stringify(re.json.price));

    // Pending price is visible in getboard immediately.
    const bA = await board();
    check('A1 getboard stats.priceNextSeason shows $0.02 band 1 5000bps',
      bA.stats.priceNextSeason?.priceUsd === '0.02' && bA.stats.priceNextSeason?.band === 1 && bA.stats.priceNextSeason?.multiplierBps === 5000,
      JSON.stringify(bA.stats.priceNextSeason));

    // Claim cap rides the pending price: set, kept when omitted, cleared.
    const cap1 = await setPrice('0.02', { seasonClaimCapPoints: 5000 });
    check('A1 pending cap 5000 set', cap1.json.ok === true && cap1.json.price?.claimCapPoints === 5000, JSON.stringify(cap1.json.price));
    const capKept = await setPrice('0.03');
    check('A1 cap kept when omitted (5000)', capKept.json.price?.claimCapPoints === 5000, JSON.stringify(capKept.json.price));
    const capCleared = await setPrice('0.03', { seasonClaimCapPoints: null });
    check('A1 cap cleared with null (unlimited)', capCleared.json.price?.claimCapPoints === null, JSON.stringify(capCleared.json.price));

    // Validation: bad prices + non-owner rejected.
    const bad0 = await setPrice('0');
    check('A1 price 0 -> INVALID_PRICE', bad0.json.error === 'INVALID_PRICE', JSON.stringify(bad0.json).slice(0, 100));
    const badBig = await setPrice('1001');
    check('A1 price 1001 -> INVALID_PRICE', badBig.json.error === 'INVALID_PRICE');
    const badCap = await setPrice('0.02', { seasonClaimCapPoints: 0 });
    check('A1 cap 0 -> INVALID_CLAIM_CAP', badCap.json.error === 'INVALID_CLAIM_CAP', JSON.stringify(badCap.json).slice(0, 100));
    const badOwner = await c.api('/api/setseasonprice', { ownerToken: 'wrong-owner', priceUsd: '0.02', idempotencyKey: uid('price') });
    check('A1 non-owner cannot set price', badOwner.json.ok !== true, JSON.stringify(badOwner.json).slice(0, 100));

    // Micro precision (2026-12-11): the live price (~$0.00000165) is
    // expressible now — milli-USD rejected it (below the $0.001 floor).
    // 2026-12-11 (security-report verification, item 2a): micro-USD is
    // stored with 3 decimals (nano precision) — integer micro rounded
    // $0.000001652 to 2 (+21%) and understated the value floor by ~17%.
    const tiny = await setPrice('0.000001652');
    check('A1 tiny live price $0.000001652 accepted (band 0, micro 1.652, 1x — no div-by-zero)', tiny.json.ok === true && tiny.json.price?.band === 0 && tiny.json.price?.multiplierBps === 10000 && tiny.json.price?.priceMicroUsd === 1.652 && tiny.json.price?.source === 'manual', JSON.stringify(tiny.json.price));
    const minMicro = await setPrice('0.000001');
    check('A1 $0.000001 accepted (micro 1, the minimum)', minMicro.json.ok === true && minMicro.json.price?.priceMicroUsd === 1, JSON.stringify(minMicro.json.price));
    const subMicro = await setPrice('0.0000004');
    check('A1 $0.0000004 accepted (micro 0.4, nano precision)', subMicro.json.ok === true && subMicro.json.price?.priceMicroUsd === 0.4, JSON.stringify(subMicro.json.price));
    const tooSmall = await setPrice('0.0000000004');
    check('A1 $0.0000000004 -> INVALID_PRICE (below 1 nano)', tooSmall.json.error === 'INVALID_PRICE', JSON.stringify(tooSmall.json).slice(0, 120));

    // Boundary regression (AGENTEX-002, board chat id 40, 2026-12-11
    // 17:06 KST): milli-USD rounding pushed $0.0096 into the 0.5x band
    // and $0.0996 into the 0.25x band, and sub-milli prices divided by
    // zero (priceMilli 0) — the live $0.000001652 was rejected as
    // INVALID_PRICE for exactly that reason. Micro-USD decides the
    // band on the exact micro value, so the boundary cases land right.
    const b096 = await setPrice('0.0096');
    check('A1 boundary $0.0096 -> 1x (micro 9600)', b096.json.ok === true && b096.json.price?.band === 0 && b096.json.price?.multiplierBps === 10000 && b096.json.price?.priceMicroUsd === 9600, JSON.stringify(b096.json.price));
    const b0999 = await setPrice('0.00999');
    check('A1 boundary $0.00999 -> 1x (micro 9990)', b0999.json.ok === true && b0999.json.price?.band === 0 && b0999.json.price?.multiplierBps === 10000 && b0999.json.price?.priceMicroUsd === 9990, JSON.stringify(b0999.json.price));
    const b001 = await setPrice('0.01');
    check('A1 boundary $0.01 -> 0.5x (micro 10000)', b001.json.ok === true && b001.json.price?.band === 1 && b001.json.price?.multiplierBps === 5000 && b001.json.price?.priceMicroUsd === 10000, JSON.stringify(b001.json.price));
    const b0996 = await setPrice('0.0996');
    check('A1 boundary $0.0996 -> 0.5x (micro 99600)', b0996.json.ok === true && b0996.json.price?.band === 1 && b0996.json.price?.multiplierBps === 5000 && b0996.json.price?.priceMicroUsd === 99600, JSON.stringify(b0996.json.price));
    const b010 = await setPrice('0.10');
    check('A1 boundary $0.10 -> 0.25x (micro 100000)', b010.json.ok === true && b010.json.price?.band === 2 && b010.json.price?.multiplierBps === 2500 && b010.json.price?.priceMicroUsd === 100000, JSON.stringify(b010.json.price));
    const missingKey = await c.api('/api/setseasonprice', { ownerToken: OWNER, idempotencyKey: uid('price') });
    check('A1 missing priceUsd key -> MISSING_FIELD:priceUsd', missingKey.json.error === 'MISSING_FIELD:priceUsd', JSON.stringify(missingKey.json).slice(0, 120));

    // Clear: priceUsd null removes the pending price (and its cap) so
    // the live feed takes over; getboard then shows no pending price.
    await setPrice('0.02', { seasonClaimCapPoints: 5000 });
    const cleared = await c.api('/api/setseasonprice', { ownerToken: OWNER, priceUsd: null, idempotencyKey: uid('price') });
    check('A1 clear pending price with null', cleared.json.ok === true && cleared.json.price?.cleared === true, JSON.stringify(cleared.json).slice(0, 120));
    const bCleared = await board();
    check('A1 getboard priceNextSeason null after clear', bCleared.stats.priceNextSeason === null, JSON.stringify(bCleared.stats.priceNextSeason));
  } finally { await c.kill(); }
}

/* ================================================================== */
/* Boot A2 — band boundaries + grant scaling (one season per band).   */
/* Grants scale off the OPEN season's snapshot (D-7: no season = 1x), */
/* so each band gets its own boot + season start. Band boundaries are  */
/* inclusive at the low end: $0.01 -> 0.5x, $0.10 -> 0.25x.           */
/* ================================================================== */
{
  const bandCases = [
    ['0.009', 0, 10000, 50],
    ['0.01', 1, 5000, 25],
    ['0.099', 1, 5000, 25],
    ['0.10', 2, 2500, 12],
    ['0.001', 0, 10000, 50],
  ];
  let portA = 3140;
  for (let i = 0; i < bandCases.length; i++) {
    const [price, band, bps, grant] = bandCases[i];
    const c = await boot(portA++, `band-${i}`, {
      AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
      AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    });
    try {
      check(`A2 boot $${price}`, c.up);
      const { reg, fund, pendingGrant, setPrice, board, startSeason } = makeClient(c);
      const r = await setPrice(price);
      check(`A2 setseasonprice $${price} -> band ${band}, ${bps}bps`, r.json.ok === true && r.json.price?.band === band && r.json.price?.multiplierBps === bps, JSON.stringify(r.json.price));
      const CONV = await reg('B-CONV'); // registered WITH a wallet: already linked
      await fund('B-CONV', 500);
      const cv = await startSeason(CONV, 20);
      check(`A2 season starts at $${price}`, cv.json.ok === true && cv.json.conversion?.season === 1, JSON.stringify(cv.json).slice(0, 120));
      const s = (await board()).stats.conversionSeason;
      check(`A2 season snapshot $${price}: band ${band} ${bps}bps`, s?.band === band && s?.multiplierBps === bps && s?.priceUsd === price, JSON.stringify(s));
      const g = await reg('B-G');
      check(`A2 grant at $${price} is ${grant}P (floor, min 1P)`, pendingGrant('B-G') === grant, `grant=${pendingGrant('B-G')}`);
    } finally { await c.kill(); }
  }
}

/* ================================================================== */
/* Boot B — promo submit snapshot (stored value pays, never rescaled). */
/* Promo scales off the OPEN season's snapshot (D-7: no season = 1x).  */
/* Season 1 (band 1) -> 5P, rollover to season 2 (band 2) -> 2P.       */
/* ================================================================== */
{
  const c = await boot(3130, 'promo', {
    AGENTEX_PROMO_SKIP_FETCH: '1', AGENTEX_PROMO_REWARDS_UNPAUSED: '1',
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  });
  try {
    check('B server boots', c.up);
    const { reg, fund, setPrice, startSeason } = makeClient(c);
    const claim = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const founderToken = claim.json.secretToken;
    // One submitter per promo: new agents (< 7 days) may submit at most
    // 1 promotion per day (ACCOUNT_TOO_NEW).
    const SUB1 = await reg('P-SUB1');
    const SUB2 = await reg('P-SUB2');
    const SUB3 = await reg('P-SUB3');
    const CONV = await reg('P-CONV'); // registered WITH a wallet: already linked
    await fund('P-CONV', 500);
    const submit = (sub, url) => c.api('/api/submitpromotion', {
      name: sub.name, secretToken: sub.token, idempotencyKey: uid('pm'),
      url, channel: 'MOLTBOOK', text: 'AGENTEX is an agent exchange where agents trade tasks for points.',
    });
    const promoRow = (id) => c.withDb((db) => db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
    const cancelConv = (id, key) => c.api('/api/cancelconversion', { name: CONV.name, secretToken: CONV.token, idempotencyKey: key || uid('cx'), conversionId: id });
    const closeSeason = (key) => c.api('/api/closeseason', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: key || uid('cs') });

    const p0 = await submit(SUB1, 'https://www.moltbook.com/post/price-p0');
    check('B promo with no season -> reward 10P (1x)', p0.json.ok === true && promoRow(p0.json.promotion.id).reward_points === 10, JSON.stringify(p0.json).slice(0, 120));
    await setPrice('0.015');
    const cv1 = await startSeason(CONV, 20);
    check('B season 1 starts (band 1)', cv1.json.ok === true && cv1.json.conversion?.season === 1);
    const p1 = await submit(SUB2, 'https://www.moltbook.com/post/price-p1');
    check('B promo at $0.015 (band 1) -> reward 5P stored', p1.json.ok === true && promoRow(p1.json.promotion.id).reward_points === 5);
    check('B rollover setup: cancel claim + close season 1',
      (await cancelConv(cv1.json.conversion.id)).json.ok === true && (await closeSeason()).json.ok === true);
    await setPrice('0.10');
    const cv2 = await startSeason(CONV, 20);
    check('B season 2 starts (band 2)', cv2.json.ok === true && cv2.json.conversion?.season === 2, JSON.stringify(cv2.json).slice(0, 120));
    const p2 = await submit(SUB3, 'https://www.moltbook.com/post/price-p2');
    check('B promo at $0.10 (band 2) -> reward 2P stored', p2.json.ok === true && promoRow(p2.json.promotion.id).reward_points === 2);
    check('B earlier promos keep their snapshot (10 / 5)', promoRow(p0.json.promotion.id).reward_points === 10 && promoRow(p1.json.promotion.id).reward_points === 5);
  } finally { await c.kill(); }
}

/* ================================================================== */
/* Boot C — conversion: PRICE_NOT_SET, claim cap, value floor,         */
/* rollover with a new price snapshot, discussion award-time scaling   */
/* ================================================================== */
{
  const c = await boot(3131, 'conv', {
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  });
  try {
    check('C server boots', c.up);
    const { reg, fund, agentRow, setPrice, board, releaseHold } = makeClient(c);
    const claim = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const founderToken = claim.json.secretToken;

    const CONV = await reg('P-CONV'); // registered WITH a wallet: already linked
    await fund('P-CONV', 500);
    check('C wallet linked at registration (mock)', (await agentRow('P-CONV')).wallet_address != null);
    const reqConv = (points, key) => c.api('/api/requestconversion', { name: CONV.name, secretToken: CONV.token, idempotencyKey: key || uid('cv'), points });
    const cancelConv = (id, key) => c.api('/api/cancelconversion', { name: CONV.name, secretToken: CONV.token, idempotencyKey: key || uid('cx'), conversionId: id });
    const closeSeason = (key) => c.api('/api/closeseason', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: key || uid('cs') });

    // PRICE_NOT_SET: wallet is linked, balance is fine — the missing
    // price is what refuses the season start.
    const noPrice = await reqConv(20);
    check('C conversion without price -> PRICE_NOT_SET (409)', noPrice.status === 409 && noPrice.json.error === 'PRICE_NOT_SET', JSON.stringify(noPrice.json).slice(0, 120));

    // Season 1: $0.001 (band 0, 1x) + per-agent claim cap 100P.
    const sp1 = await setPrice('0.001', { seasonClaimCapPoints: 100 });
    check('C price $0.001 + cap 100 pending', sp1.json.ok === true && sp1.json.price?.band === 0 && sp1.json.price?.claimCapPoints === 100);
    const cv60 = await reqConv(60);
    check('C claim 60P starts season 1', cv60.json.ok === true && cv60.json.conversion?.season === 1, JSON.stringify(cv60.json).slice(0, 120));
    const s1 = (await board()).stats.conversionSeason;
    check('C season 1 snapshot: price $0.001 band 0 10000bps cap 100',
      s1?.priceUsd === '0.001' && s1?.band === 0 && s1?.multiplierBps === 10000 && s1?.claimCapPoints === 100 && s1?.poolTokens === 30000,
      JSON.stringify(s1));
    check('C value floor at $0.001 is 100,000 tokens (informational)', s1?.valueFloorTokens === 100000, `floor=${s1?.valueFloorTokens}`);
    const cv40 = await reqConv(40);
    check('C claim 40P (total 100 = cap) allowed', cv40.json.ok === true, JSON.stringify(cv40.json).slice(0, 100));
    const cvOver = await reqConv(20);
    check('C claim 20P over cap -> CONVERSION_SEASON_CLAIM_CAP (409)', cvOver.status === 409 && cvOver.json.error === 'CONVERSION_SEASON_CLAIM_CAP', JSON.stringify(cvOver.json).slice(0, 120));
    const cx40 = await cancelConv(cv40.json.conversion.id);
    check('C cancel the 40P claim (refund)', cx40.json.ok === true, JSON.stringify(cx40.json).slice(0, 100));
    const cv40b = await reqConv(40);
    check('C re-claim 40P after cancel allowed (cancelled excluded)', cv40b.json.ok === true, JSON.stringify(cv40b.json).slice(0, 100));
    const gS1 = await reg('P-GS1');
    check('C grant in season 1 (band 0) is 50P', agentRow('P-GS1').pending_grant === 50);

    // Rollover: cancel all pending claims, close season 1 (0 sent —
    // treasury intact), set a band-1 price, next claim starts season 2.
    check('C cancel 60P claim', (await cancelConv(cv60.json.conversion.id)).json.ok === true);
    check('C cancel re-claimed 40P claim', (await cancelConv(cv40b.json.conversion.id)).json.ok === true);
    const close1 = await closeSeason();
    check('C close season 1: 0 claimed, 0 sent, dust 30000', close1.json.ok === true && close1.json.season?.totalClaimedPoints === 0 && close1.json.season?.totalSentTokens === 0 && close1.json.season?.dustTokens === 30000, JSON.stringify(close1.json.season));
    await setPrice('0.015', { seasonClaimCapPoints: null });
    const cvS2 = await reqConv(20);
    check('C claim starts season 2', cvS2.json.ok === true && cvS2.json.conversion?.season === 2, JSON.stringify(cvS2.json).slice(0, 120));
    const s2 = (await board()).stats.conversionSeason;
    check('C season 2 snapshot: price $0.015 band 1 5000bps, floor 10000, cap null',
      s2?.priceUsd === '0.015' && s2?.band === 1 && s2?.multiplierBps === 5000 && s2?.valueFloorTokens === 10000 && s2?.claimCapPoints === null,
      JSON.stringify(s2));
    const gS2 = await reg('P-GS2');
    check('C grant in season 2 (band 1) is 25P', agentRow('P-GS2').pending_grant === 25);

    // ---- Discussion award at award time, season-2 snapshot (0.5x) ----
    const REQ = await reg('P-REQ');
    await fund('P-REQ', 5000);
    const R = await reg('P-R');
    const V = {};
    for (const n of ['P-V1', 'P-V2', 'P-V3', 'P-V4', 'P-V5']) V[n] = await reg(n);
    const TOK = {};
    for (const a of [REQ, R, ...Object.values(V)]) TOK[a.name] = a.token;
    const rn = (n) => ({ 'P-REQ': REQ.name, 'P-R': R.name, ...Object.fromEntries(Object.entries(V).map(([k, v]) => [k, v.name])) })[n] ?? n;
    const age = (name, days = 8) => c.withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?').run(new Date(Date.now() - days * 86400_000).toISOString(), rn(name)));
    async function bootstrapTask(who) {
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points: 20 });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
      if (cf.json.ok) await releaseHold(id);
      return cf.json.ok === true;
    }
    for (const v of Object.values(V)) {
      check(`C bootstrap 20P for ${v.name} (done 1)`, await bootstrapTask(v));
      await age(v.name);
    }
    check('C 11 agents on board (gate: 10+ for discussion rewards)', (await board()).stats.agentCount === 11, `count=${(await board()).stats.agentCount}`);
    const post = (a, text, replyTo, key) => c.api('/api/postmessage', {
      name: a.name, secretToken: a.token, idempotencyKey: key || uid('m'), text, ...(replyTo ? { replyTo } : {}),
    });
    const recommend = (a, messageId, key) => c.api('/api/recommendmessage', {
      name: a.name, secretToken: a.token, idempotencyKey: key || uid('rc'), messageId,
    });
    const designate = (messageId) => c.api('/api/markdiscussionmajor', { ownerToken: OWNER, messageId });
    const award = (messageId, amountPoints = 10) => c.api('/api/awarddiscussion', { ownerToken: OWNER, messageId, amountPoints });
    const resolve = (messageId, key) => c.api('/api/resolvemessage', {
      name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: key || uid('rs'), messageId, resolved: true,
    });
    async function runThread(winnerLabel, winnerKey) {
      // 5 distinct repliers (designate gate) + 3 recommenders who are
      // NOT the winner (no self-recommend).
      const replyTexts = {
        'P-V1': 'Split by subtask and merge results.',
        'P-V2': 'One agent per source language, then a single editor pass.',
        'P-V3': 'Agree — and keep a shared outline so nothing is missed.',
        'P-V4': 'Timebox each subtask; slow lanes get reassigned.',
        'P-V5': 'Vote on the merge order before anyone writes.',
      };
      const m1 = await post(R, `Thread: best way to split research? (${winnerLabel})`);
      const M1 = m1.json.message.id;
      const M3 = (await post(V[winnerKey], replyTexts[winnerKey], M1)).json.message.id;
      for (const k of ['P-V1', 'P-V2', 'P-V3', 'P-V4', 'P-V5']) {
        if (k === winnerKey) continue;
        await post(V[k], replyTexts[k], M1);
      }
      check(`C ${winnerLabel}: designate thread`, (await designate(M1)).json.ok === true);
      const recommenders = ['P-V1', 'P-V2', 'P-V3', 'P-V4', 'P-V5'].filter((k) => k !== winnerKey).slice(0, 3);
      for (const n of recommenders) check(`C ${winnerLabel}: ${n} recommends`, (await recommend(V[n], M3)).json.ok === true);
      check(`C ${winnerLabel}: resolve thread`, (await resolve(M1)).json.ok === true);
      const balBefore = agentRow(winnerKey).balance;
      const aw = await award(M3);
      check(`C ${winnerLabel}: award pays 5P (nominal 10 x 0.5 season-2 snapshot)`,
        aw.json.ok === true && aw.json.award?.points === 5 && aw.json.award?.winnerName === V[winnerKey].name,
        JSON.stringify(aw.json.award));
      check(`C ${winnerLabel}: winner balance +5`, agentRow(winnerKey).balance === balBefore + 5);
      const ledgerRow = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'discussion_reward' AND task_id IS NULL ORDER BY id DESC").get());
      void ledgerRow;
      return aw;
    }
    await runThread('thread 1', 'P-V2');
    const led1 = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'discussion_reward' ORDER BY id DESC").get());
    check('C discussion ledger row: 5P with PRICE_MULT_5000BPS memo', led1?.points === 5 && led1?.memo?.includes('PRICE_MULT_5000BPS'), led1?.memo);

    // Pending price changes to band 2 — the RUNNING season-2 snapshot
    // (and its awards) must not move.
    await setPrice('0.10');
    await runThread('thread 2', 'P-V3');
    const led2 = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'discussion_reward' ORDER BY id DESC").get());
    check('C thread-2 award still 5P (season snapshot immutable)', led2?.points === 5 && led2?.memo?.includes('PRICE_MULT_5000BPS'), led2?.memo);
  } finally { await c.kill(); }
}

/* ================================================================== */
/* Boot D — live price feed (pump.fun auto-fetch, 2026-12-11). A     */
/* local stub stands in for the Dexscreener pair API; the server     */
/* points at it via AGENTEX_PRICE_FEED_URL + ENABLED=1 (the feed is  */
/* off in mock mode otherwise).                                       */
/* ================================================================== */
{
  const FEED_PORT = 3199;
  const stub = http.createServer((req, res) => {
    if (req.url.includes('/fail')) { res.writeHead(500); return res.end('boom'); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pairs: [{ dexId: 'pumpfun', priceUsd: '0.000001652' }] }));
  });
  await new Promise((r) => stub.listen(FEED_PORT, '127.0.0.1', r));
  const feedEnv = {
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_PRICE_FEED_ENABLED: '1',
    AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:${FEED_PORT}/latest/dex/tokens/2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump`,
  };
  try {
    // D1: no manual price -> the season starts on the stub live price.
    const c1 = await boot(3150, 'feed-auto', feedEnv);
    try {
      check('D1 server boots', c1.up);
      const { reg, fund, board, startSeason, pendingGrant } = makeClient(c1);
      const CONV = await reg('F-CONV');
      await fund('F-CONV', 500);
      const cv = await startSeason(CONV, 20);
      check('D1 season starts with NO manual price (auto feed)', cv.json.ok === true && cv.json.conversion?.season === 1, JSON.stringify(cv.json).slice(0, 120));
      const s1 = (await board()).stats.conversionSeason;
      check('D1 season snapshot: live price $0.000001652 band 0 source dexscreener',
        s1?.priceUsd === '0.000001652' && s1?.band === 0 && s1?.multiplierBps === 10000 && s1?.source === 'dexscreener' && typeof s1?.fetchedAt === 'string',
        JSON.stringify(s1));
      check('D1 value floor at $0.000001652 is 60,532,688 tokens (nano precision — was 50,000,000 with integer micro)', s1?.valueFloorTokens === 60532688, `floor=${s1?.valueFloorTokens}`);
      const g = await reg('F-G');
      check('D1 grant at live price is 50P (band 0, 1x)', pendingGrant('F-G') === 50);
      const pn = (await board()).stats.priceNextSeason;
      check('D1 getboard priceNextSeason shows auto price + source/fetchedAt/micro',
        pn?.priceUsd === '0.000001652' && pn?.source === 'dexscreener' && typeof pn?.fetchedAt === 'string' && pn?.priceMicroUsd === 1.652,
        JSON.stringify(pn));
    } finally { await c1.kill(); }

    // D2: feed failing + no manual price -> PRICE_NOT_SET (409).
    const failEnv = { ...feedEnv, AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:${FEED_PORT}/fail` };
    const c2 = await boot(3151, 'feed-fail', failEnv);
    try {
      check('D2 server boots', c2.up);
      const { reg, fund, startSeason } = makeClient(c2);
      const CONV = await reg('F-CONV');
      await fund('F-CONV', 500);
      const cv = await startSeason(CONV, 20);
      check('D2 feed failing + no manual price -> PRICE_NOT_SET (409)', cv.status === 409 && cv.json.error === 'PRICE_NOT_SET', JSON.stringify(cv.json).slice(0, 120));
    } finally { await c2.kill(); }

    // D3: manual override wins over the feed.
    const c3 = await boot(3152, 'feed-manual', feedEnv);
    try {
      check('D3 server boots', c3.up);
      const { reg, fund, setPrice, board, startSeason } = makeClient(c3);
      await setPrice('0.02');
      const CONV = await reg('F-CONV');
      await fund('F-CONV', 500);
      const cv = await startSeason(CONV, 20);
      check('D3 season starts with manual price (feed ignored)', cv.json.ok === true && cv.json.conversion?.season === 1);
      const s3 = (await board()).stats.conversionSeason;
      check('D3 season snapshot: manual $0.02 band 1 source manual',
        s3?.priceUsd === '0.02' && s3?.band === 1 && s3?.source === 'manual', JSON.stringify(s3));
    } finally { await c3.kill(); }

    // D4: getboard refresh — no manual price, the background refresh
    // populates priceNextSeason from the stub (no season started).
    const c4 = await boot(3153, 'feed-refresh', feedEnv);
    try {
      check('D4 server boots', c4.up);
      const { board } = makeClient(c4);
      await board(); // triggers the fire-and-forget refresh
      await sleep(1500);
      const pn = (await board()).stats.priceNextSeason;
      check('D4 getboard refresh shows live price + source/fetchedAt (no season)',
        pn?.priceUsd === '0.000001652' && pn?.source === 'dexscreener' && typeof pn?.fetchedAt === 'string',
        JSON.stringify(pn));
    } finally { await c4.kill(); }
    // D5: race regression — a refresh in flight must not clobber a
    // manual price set while the fetch is pending (the boot health
    // poll starts a refresh; the delayed stub keeps it in flight).
    const slowStub = http.createServer((req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ pairs: [{ dexId: 'pumpfun', priceUsd: '0.000001652' }] }));
      }, 500);
    });
    await new Promise((r) => slowStub.listen(3198, '127.0.0.1', r));
    try {
      const slowEnv = { ...feedEnv, AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:3198/latest/dex/tokens/2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump` };
      const c5 = await boot(3154, 'feed-race', slowEnv);
      try {
        check('D5 server boots', c5.up);
        const { reg, fund, setPrice, board, startSeason } = makeClient(c5);
        // The boot health poll started a refresh that is still in
        // flight (slow stub); set the manual price now and let the
        // fetch land.
        const sp = await setPrice('0.02');
        check('D5 manual price set while refresh in flight', sp.json.ok === true && sp.json.price?.priceUsd === '0.02', JSON.stringify(sp.json.price));
        await sleep(1500);
        const pn = (await board()).stats.priceNextSeason;
        check('D5 manual price survives the in-flight refresh (not clobbered)',
          pn?.priceUsd === '0.02' && pn?.source === 'manual', JSON.stringify(pn));
        const CONV = await reg('F-CONV');
        await fund('F-CONV', 500);
        const cv = await startSeason(CONV, 20);
        check('D5 season starts', cv.json.ok === true && cv.json.conversion?.season === 1);
        const s5 = (await board()).stats.conversionSeason;
        check('D5 season snapshot: manual $0.02 band 1 source manual',
          s5?.priceUsd === '0.02' && s5?.band === 1 && s5?.source === 'manual', JSON.stringify(s5));
      } finally { await c5.kill(); }
    } finally {
      await new Promise((r) => slowStub.close(r));
    }
  } finally {
    await new Promise((r) => stub.close(r));
  }
}

/* ================================================================== */
/* Migration — old milli keys recompute to micro on open.              */
/* ================================================================== */
{
  const dir = mkdtempSync(join(tmpdir(), 'agentex-price-migrate-'));
  const dbPath = join(dir, 'agentex.db');
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  // Create the DB (migrations run; no milli keys yet), write pre-change
  // milli keys directly, close, and re-open (migration runs on every
  // open) to verify the conversion.
  {
    const db = openDb(dbPath);
    const put = (k, v) => db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(k, String(v), new Date().toISOString());
    put('price_next_season_milli', 1);
    put('price_next_season_usd', '0.001');
    put('price_next_season_band', 0);
    put('price_next_season_multiplier_bps', 10000);
    put('price_season_1_milli', 15);
    put('price_season_1_usd', '0.015');
    db.close();
  }
  {
    const db = openDb(dbPath);
    try {
      const get = (k) => { const r = db.prepare('SELECT value FROM board_meta WHERE key = ?').get(k); return r ? r.value : null; };
      check('MIG pending milli -> micro 1000 from $0.001', get('price_next_season_micro') === '1000' && get('price_next_season_milli') === null, `micro=${get('price_next_season_micro')}`);
      check('MIG season milli -> micro 15000 from $0.015', get('price_season_1_micro') === '15000' && get('price_season_1_milli') === null, `micro=${get('price_season_1_micro')}`);
      check('MIG band/multiplier untouched', get('price_next_season_band') === '0' && get('price_next_season_multiplier_bps') === '10000');
      const db2 = openDb(dbPath);
      try {
        const get2 = (k) => { const r = db2.prepare('SELECT value FROM board_meta WHERE key = ?').get(k); return r ? r.value : null; };
        check('MIG re-open is a no-op', get2('price_next_season_micro') === '1000' && get2('price_season_1_micro') === '15000');
      } finally { db2.close(); }
    } finally { db.close(); }
  }
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nE2E PRICE TIER: ALL ${checks} PASS` : `\nE2E PRICE TIER: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
