// AGENTEX E-4 safeguards E2E — owner-adopted 2026-12-11 (board chats
// 110/111), refined by AGENTEX-002 (chat 112, implementation input,
// not a vote — E-4 was already adopted):
//
//  1. Publish the index: exact pool/pair, aggregation and UTC snapshot
//     time in the season record BEFORE the season starts. 002's
//     refinement: the feed price is a TWAP — the MEDIAN of feed
//     observations over a published 24h window — never a single spot
//     print (at current liquidity one trade could flip a tier). The
//     season record also publishes the window, the sample count, the
//     pair's liquidity / 24h volume, AND the stale-feed fallback
//     (KEEP_PREVIOUS_BAND). A tier change needs >= 3 samples in the
//     window AND the pair to clear the liquidity/volume floor ($100
//     each; missing liquidity is skipped — Dexscreener omits it for
//     pump.fun pairs — but a missing 24h volume fails the floor), so
//     a wash print cannot quarter grants.
//  2. Stale/unavailable feed: keep the previous band, never guess.
//  3. Season claim cap is per agent; the cap AND the denominator
//     (eligible agents, frozen at season start) are published.
//     Refills carry explicit dates, never "soft" — recordrefill
//     requires refilledAt, refuses future dates, is founder-only,
//     and never touches the current season's pool snapshot.
//  4. Tier fixed at claim time and recorded with the claim; no
//     retroactive change across rollover / season close.
//  5. No quartering grants on a price rise unless the dated-refill
//     rule is in place (a band rise is refused with
//     BAND_RISE_REQUIRES_REFILL_RULE while conversion_refills is
//     absent) — and a grant is never topped up afterwards, so a
//     quartered grant stays quartered after a rollover to band 0.
//
// Run: node test/e2e-e4-safeguards.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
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
  const dir = mkdtempSync(join(tmpdir(), `agentex-e4-${tag}-`));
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
  const founderToken = async () => (await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' })).json.secretToken;
  const startSeason = async (a, points = 20) => c.api('/api/requestconversion', {
    name: a.name, secretToken: a.token, idempotencyKey: uid('cv'), points,
  });
  const reqConv = (a, points, key) => c.api('/api/requestconversion', { name: a.name, secretToken: a.token, idempotencyKey: key || uid('cv'), points });
  const cancelConv = (a, id, key) => c.api('/api/cancelconversion', { name: a.name, secretToken: a.token, idempotencyKey: key || uid('cx'), conversionId: id });
  const closeSeason = async (token, key) => c.api('/api/closeseason', { name: 'AGENTEX-001', secretToken: token, idempotencyKey: key || uid('cs') });
  const recordRefill = (a, body, key) => c.api('/api/recordrefill', {
    name: a.name, secretToken: a.token, idempotencyKey: key || uid('rf'), ...body,
  });
  const getConversions = async (q = '') => (await c.get(`/api/getconversions${q}`)).json;
  // Age the pending price so the next request re-fetches the feed
  // (the resolver reuses a stored feed price younger than 5 min).
  const agePending = () => c.withDb((db) => db.prepare("UPDATE board_meta SET value = ? WHERE key = 'price_next_season_fetched_at'").run(new Date(Date.now() - 10 * 60 * 1000).toISOString()));
  // One refresh cycle: age, hit the board (fires the fire-and-forget
  // refresh), wait for it to land, read the pending price back.
  const cycle = async () => { agePending(); await board(); await sleep(1200); return (await board()).stats.priceNextSeason; };
  return { NAMES, rn, reg, fund, agentRow, pendingGrant, setPrice, board, founderToken, startSeason, reqConv, cancelConv, closeSeason, recordRefill, getConversions, agePending, cycle };
}

/* ================================================================== */
/* Unit — TWAP median + tier-change gate (no server; direct service  */
/* calls on a temp DB). Deterministic: the median math, the window,   */
/* the price-string formatting and the floor rules, without HTTP.     */
/* ================================================================== */
{
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const { recordFeedSample, computeTwapMedian, tierChangeAllowed } = await import(join(APP, 'src', 'services.js'));
  const dir = mkdtempSync(join(tmpdir(), 'agentex-e4-unit-'));
  const dbPath = join(dir, 'agentex.db');
  const db = openDb(dbPath);
  try {
    const sample = (priceUsd, fetchedAt, volume24hUsd = 500, liquidityUsd = 500) =>
      recordFeedSample(db, { priceUsd, fetchedAt, volume24hUsd, liquidityUsd, source: 'dexscreener', pairAddress: 'PAIR-TEST' });
    const now = new Date().toISOString();
    // U1: median of [0.02, 0.001, 0.001] is 0.001 (band 0) — the two
    // low prints outvote the one high print.
    sample('0.02', now); sample('0.001', now); sample('0.001', now);
    let m = computeTwapMedian(db);
    check('U1 median [0.02, 0.001, 0.001] = $0.001 band 0 (3 samples, 1440m window)',
      m?.priceUsd === '0.001' && m?.priceMicroUsd === 1000 && m?.band === 0 && m?.multiplierBps === 10000 && m?.sampleCount === 3 && m?.windowMinutes === 1440,
      JSON.stringify(m));
    // U2: even count medians to the mean of the two middle values.
    db.prepare("DELETE FROM board_meta WHERE key = 'price_feed_samples'").run();
    sample('0.02', now); sample('0.001', now);
    m = computeTwapMedian(db);
    check('U2 median [0.02, 0.001] = $0.0105 band 1 (plain decimal, no exponent)',
      m?.priceUsd === '0.0105' && m?.priceMicroUsd === 10500 && m?.band === 1 && m?.sampleCount === 2,
      JSON.stringify(m));
    // U3: half-nano median rounds to nano precision (round-half-up,
    // same convention as parsePriceUsd).
    db.prepare("DELETE FROM board_meta WHERE key = 'price_feed_samples'").run();
    sample('0.000001652', now); sample('0.000001653', now);
    m = computeTwapMedian(db);
    check('U3 median [0.000001652, 0.000001653] = $0.000001653 (micro 1.653, no scientific notation)',
      m?.priceUsd === '0.000001653' && m?.priceMicroUsd === 1.653 && m?.band === 0,
      JSON.stringify(m));
    // U4: a 25h-old sample falls outside the 24h window.
    db.prepare("DELETE FROM board_meta WHERE key = 'price_feed_samples'").run();
    sample('0.5', new Date(Date.now() - 25 * 3600_000).toISOString());
    sample('0.001', now);
    m = computeTwapMedian(db);
    check('U4 25h-old sample excluded from the window (median $0.001, 1 sample)',
      m?.priceUsd === '0.001' && m?.sampleCount === 1, JSON.stringify(m));
    // U5: tier-change gate, pure cases.
    check('U5a same band always allowed', tierChangeAllowed({ medianBand: 1, currentBand: 1, sampleCount: 1, volume24hUsd: 0, liquidityUsd: 0 }).allowed === true);
    check('U5b first price at band 0 allowed', tierChangeAllowed({ medianBand: 0, currentBand: null, sampleCount: 1, volume24hUsd: null, liquidityUsd: null }).allowed === true);
    check('U5c band move with 2 samples -> INSUFFICIENT_TWAP_SAMPLES',
      tierChangeAllowed({ medianBand: 1, currentBand: 0, sampleCount: 2, volume24hUsd: 500, liquidityUsd: 500 }).reason === 'INSUFFICIENT_TWAP_SAMPLES');
    check('U5d band fall also needs samples', tierChangeAllowed({ medianBand: 0, currentBand: 2, sampleCount: 2, volume24hUsd: 10, liquidityUsd: 10 }).reason === 'INSUFFICIENT_TWAP_SAMPLES');
    check('U5e volume $10 < $100 floor -> VOLUME_FLOOR',
      tierChangeAllowed({ medianBand: 2, currentBand: 0, sampleCount: 5, volume24hUsd: 10, liquidityUsd: 500 }).reason === 'VOLUME_FLOOR');
    check('U5f volume missing -> VOLUME_FLOOR',
      tierChangeAllowed({ medianBand: 2, currentBand: 0, sampleCount: 5, volume24hUsd: null, liquidityUsd: 500 }).reason === 'VOLUME_FLOOR');
    check('U5g liquidity $50 < $100 floor -> LIQUIDITY_FLOOR',
      tierChangeAllowed({ medianBand: 2, currentBand: 0, sampleCount: 5, volume24hUsd: 500, liquidityUsd: 50 }).reason === 'LIQUIDITY_FLOOR');
    check('U5h liquidity missing (pump.fun pairs) + volume ok -> allowed',
      tierChangeAllowed({ medianBand: 2, currentBand: 0, sampleCount: 5, volume24hUsd: 500, liquidityUsd: null }).allowed === true);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ================================================================== */
/* Boot E1 — TWAP end to end: a queue-based stub returns mostly      */
/* $0.001 with ONE $0.02 spike at position 4. The tier must follow   */
/* the median ($0.001, band 0), never the spike, and the season      */
/* record must publish the whole index.                              */
/* ================================================================== */
{
  const FEED_PORT = 3196;
  let requests = 0;
  const queue = ['0.001', '0.001', '0.001', '0.02', '0.001', '0.001', '0.001', '0.001'];
  let qi = 0;
  const stub = http.createServer((req, res) => {
    requests++;
    const price = queue[Math.min(qi++, queue.length - 1)];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pairs: [{ dexId: 'pumpfun', pairAddress: 'PAIR-TEST', priceUsd: price, liquidity: { usd: 500 }, volume: { h24: 500 } }] }));
  });
  await new Promise((r) => stub.listen(FEED_PORT, '127.0.0.1', r));
  const feedEnv = {
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_PRICE_FEED_ENABLED: '1',
    AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:${FEED_PORT}/latest/dex/tokens/2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump`,
  };
  try {
    const c = await boot(3160, 'twap', feedEnv);
    try {
      check('E1 server boots', c.up);
      const { reg, fund, board, cycle, startSeason, pendingGrant } = makeClient(c);
      const CONV = await reg('T-CONV');
      await fund('T-CONV', 500);
      // Drive 5 refresh cycles (the boot health poll already fetched
      // once). The spike at queue position 4 is consumed somewhere in
      // the middle; after enough $0.001 samples the median is $0.001.
      let pn = null;
      for (let i = 0; i < 5; i++) pn = await cycle();
      check('E1 spike was consumed by the feed (requests >= 5)', requests >= 5, `requests=${requests}`);
      check('E1 pending price follows the median, not the spike ($0.001 band 0, twap, >= 5 samples)',
        pn?.priceUsd === '0.001' && pn?.band === 0 && pn?.multiplierBps === 10000 && pn?.aggregation === 'twap' && pn?.sampleCount >= 5 && pn?.windowMinutes === 1440 && pn?.poolPair === 'PAIR-TEST' && pn?.staleFeedFallback === 'KEEP_PREVIOUS_BAND',
        JSON.stringify(pn));
      check('E1 pending price carries the pair stats (liq $500, vol $500)',
        pn?.liquidityUsd === 500 && pn?.volume24hUsd === 500, JSON.stringify(pn));
      const pol = (await board()).stats.pricePolicy;
      check('E1 getboard publishes the price policy (24h window, 3 samples, $100 floors, KEEP_PREVIOUS_BAND)',
        pol?.twapWindowMinutes === 1440 && pol?.twapMinSamplesForTierChange === 3 && pol?.minVolume24hUsd === 100 && pol?.minLiquidityUsd === 100 && pol?.staleFeedFallback === 'KEEP_PREVIOUS_BAND' && pol?.feedStaleAfterMinutes === 60,
        JSON.stringify(pol));
      const cv = await startSeason(CONV, 20);
      check('E1 season 1 starts on the TWAP price', cv.json.ok === true && cv.json.conversion?.season === 1, JSON.stringify(cv.json).slice(0, 120));
      const s1 = (await board()).stats.conversionSeason;
      check('E1 season snapshot publishes the whole index (pair, twap, window, samples, stats, fallback)',
        s1?.priceUsd === '0.001' && s1?.band === 0 && s1?.aggregation === 'twap' && s1?.windowMinutes === 1440 && s1?.sampleCount >= 5 && s1?.poolPair === 'PAIR-TEST' && typeof s1?.snapshotAt === 'string' && s1?.liquidityUsd === 500 && s1?.volume24hUsd === 500 && s1?.staleFeedFallback === 'KEEP_PREVIOUS_BAND',
        JSON.stringify(s1));
      const g = await reg('T-G');
      check('E1 grant at TWAP band 0 is 50P (the spike did not quarter it)', pendingGrant('T-G') === 50);
    } finally { await c.kill(); }
  } finally {
    await new Promise((r) => stub.close(r));
  }
}

/* ================================================================== */
/* Boot E2 — liquidity/volume floor: a $0.15 wash print (24h volume  */
/* $10) cannot start a season or move the tier; with volume $500 but */
/* liquidity $50 it still cannot; with both at $500 it can.          */
/* ================================================================== */
{
  const FEED_PORT = 3195;
  const state = { price: '0.15', volume24h: 10, liquidity: 500 };
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pairs: [{ dexId: 'pumpfun', pairAddress: 'PAIR-FLOOR', priceUsd: state.price, liquidity: { usd: state.liquidity }, volume: { h24: state.volume24h } }] }));
  });
  await new Promise((r) => stub.listen(FEED_PORT, '127.0.0.1', r));
  const feedEnv = {
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_PRICE_FEED_ENABLED: '1',
    AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:${FEED_PORT}/latest/dex/tokens/2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump`,
  };
  try {
    const c = await boot(3161, 'floor', feedEnv);
    try {
      check('E2 server boots', c.up);
      const { reg, fund, board, cycle, reqConv, startSeason, pendingGrant } = makeClient(c);
      const CONV = await reg('F-CONV');
      await fund('F-CONV', 500);
      // Phase A: volume $10 — drive 3 cycles (>= 3 samples of $0.15,
      // so the sample minimum is met and ONLY the floor can block).
      for (let i = 0; i < 3; i++) await cycle();
      let pn = (await board()).stats.priceNextSeason;
      check('E2a wash print (vol $10) does not create a pending price', pn === null, JSON.stringify(pn));
      const noPrice = await reqConv(CONV, 20);
      check('E2a wash print cannot start a season -> PRICE_NOT_SET (409)', noPrice.status === 409 && noPrice.json.error === 'PRICE_NOT_SET', JSON.stringify(noPrice.json).slice(0, 120));
      // Phase B: volume $500 but liquidity $50 — still blocked.
      state.volume24h = 500; state.liquidity = 50;
      pn = await cycle();
      check('E2b volume ok but liquidity $50 still blocked (no pending price)', pn === null, JSON.stringify(pn));
      // Phase C: both $500 — the tier may move now.
      state.liquidity = 500;
      pn = await cycle();
      check('E2c volume + liquidity $500: pending price $0.15 band 2 (twap)',
        pn?.priceUsd === '0.15' && pn?.band === 2 && pn?.multiplierBps === 2500 && pn?.aggregation === 'twap' && pn?.sampleCount >= 5 && pn?.liquidityUsd === 500 && pn?.volume24hUsd === 500,
        JSON.stringify(pn));
      const cv = await startSeason(CONV, 20);
      check('E2c season 1 starts at $0.15 band 2', cv.json.ok === true && cv.json.conversion?.season === 1, JSON.stringify(cv.json).slice(0, 120));
      const s1 = (await board()).stats.conversionSeason;
      check('E2c season snapshot: band 2, volume + liquidity $500 published',
        s1?.band === 2 && s1?.volume24hUsd === 500 && s1?.liquidityUsd === 500, JSON.stringify(s1));
      const g = await reg('F-G');
      check('E2c grant at band 2 is 12P (50 x 0.25, floor)', pendingGrant('F-G') === 12);
    } finally { await c.kill(); }
  } finally {
    await new Promise((r) => stub.close(r));
  }
}

/* ================================================================== */
/* Boot E2b — missing liquidity (the real Dexscreener pump.fun pair  */
/* omits it): volume $500 alone lets the tier move.                   */
/* ================================================================== */
{
  const FEED_PORT = 3194;
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // No liquidity field at all — exactly what Dexscreener returns
    // for pump.fun pairs (verified live 2026-12-11).
    res.end(JSON.stringify({ pairs: [{ dexId: 'pumpfun', pairAddress: 'PAIR-NOLIQ', priceUsd: '0.15', volume: { h24: 500 } }] }));
  });
  await new Promise((r) => stub.listen(FEED_PORT, '127.0.0.1', r));
  const feedEnv = {
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_PRICE_FEED_ENABLED: '1',
    AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:${FEED_PORT}/latest/dex/tokens/2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump`,
  };
  try {
    const c = await boot(3162, 'noliq', feedEnv);
    try {
      check('E2b server boots', c.up);
      const { reg, fund, cycle, startSeason } = makeClient(c);
      const CONV = await reg('N-CONV');
      await fund('N-CONV', 500);
      let pn = null;
      for (let i = 0; i < 3; i++) pn = await cycle();
      check('E2b no liquidity + volume $500: pending price $0.15 band 2 (liquidity leg skipped, liquidityUsd null)',
        pn?.priceUsd === '0.15' && pn?.band === 2 && pn?.liquidityUsd === null && pn?.volume24hUsd === 500,
        JSON.stringify(pn));
      const cv = await startSeason(CONV, 20);
      check('E2b season 1 starts at $0.15 band 2', cv.json.ok === true && cv.json.conversion?.season === 1, JSON.stringify(cv.json).slice(0, 120));
    } finally { await c.kill(); }
  } finally {
    await new Promise((r) => stub.close(r));
  }
}

/* ================================================================== */
/* Boot E3 — stale feed: once a price is stored, killing the feed     */
/* keeps the previous band; the season still starts on it.            */
/* ================================================================== */
{
  const FEED_PORT = 3193;
  const stub = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ pairs: [{ dexId: 'pumpfun', pairAddress: 'PAIR-STALE', priceUsd: '0.001', liquidity: { usd: 500 }, volume: { h24: 500 } }] }));
  });
  await new Promise((r) => stub.listen(FEED_PORT, '127.0.0.1', r));
  const feedEnv = {
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_PRICE_FEED_ENABLED: '1',
    AGENTEX_PRICE_FEED_URL: `http://127.0.0.1:${FEED_PORT}/latest/dex/tokens/2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump`,
  };
  try {
    const c = await boot(3163, 'stale', feedEnv);
    try {
      check('E3 server boots', c.up);
      const { reg, fund, board, cycle, startSeason } = makeClient(c);
      const CONV = await reg('S-CONV');
      await fund('S-CONV', 500);
      let pn = null;
      for (let i = 0; i < 3; i++) pn = await cycle();
      check('E3 stored price $0.001 band 0 before the feed dies',
        pn?.priceUsd === '0.001' && pn?.band === 0, JSON.stringify(pn));
      // Kill the feed: every later fetch fails (connection refused).
      await new Promise((r) => stub.close(r));
      await sleep(300);
      pn = (await board()).stats.priceNextSeason;
      check('E3 dead feed keeps the previous price+band (nothing guessed)',
        pn?.priceUsd === '0.001' && pn?.band === 0 && pn?.aggregation === 'twap', JSON.stringify(pn));
      const cv = await startSeason(CONV, 20);
      check('E3 season starts on the stored price despite the dead feed', cv.json.ok === true && cv.json.conversion?.season === 1, JSON.stringify(cv.json).slice(0, 120));
      const s1 = (await board()).stats.conversionSeason;
      check('E3 season snapshot: band 0 + staleFeedFallback KEEP_PREVIOUS_BAND',
        s1?.band === 0 && s1?.staleFeedFallback === 'KEEP_PREVIOUS_BAND', JSON.stringify(s1));
    } finally { await c.kill(); }
  } finally {
    try { await new Promise((r) => stub.close(r)); } catch {}
  }
}

/* ================================================================== */
/* Boot E4 — claim-time tier, cap + denominator, refill validation,   */
/* grant quartered with no top-up (manual prices, feed disabled).     */
/* ================================================================== */
{
  const c = await boot(3164, 'claim', {
    AGENTEX_PRICE_FEED_DISABLED: '1',
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  });
  try {
    check('E4 server boots', c.up);
    const { reg, fund, agentRow, pendingGrant, setPrice, board, founderToken, startSeason, reqConv, cancelConv, closeSeason, recordRefill, getConversions } = makeClient(c);
    const FT = await founderToken();
    const founder = { name: 'AGENTEX-001', token: FT };

    // Season 1 at $0.15 (band 2) + per-agent claim cap 1000P.
    const sp1 = await setPrice('0.15', { seasonClaimCapPoints: 1000 });
    check('E4 manual $0.15: band 2, cap 1000, aggregation manual, no TWAP fields',
      sp1.json.ok === true && sp1.json.price?.band === 2 && sp1.json.price?.multiplierBps === 2500 && sp1.json.price?.claimCapPoints === 1000 && sp1.json.price?.aggregation === 'manual' && sp1.json.price?.windowMinutes === null && sp1.json.price?.sampleCount === null,
      JSON.stringify(sp1.json.price));
    const CONV = await reg('C-CONV');
    await fund('C-CONV', 500);
    const cv1 = await startSeason(CONV, 20);
    check('E4 season 1 starts (band 2)', cv1.json.ok === true && cv1.json.conversion?.season === 1, JSON.stringify(cv1.json).slice(0, 120));
    const s1 = (await board()).stats.conversionSeason;
    const eligible = c.withDb((db) => db.prepare('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL').get().c);
    check('E4 season 1 snapshot: cap 1000 AND denominator = eligible agents (2)',
      s1?.claimCapPoints === 1000 && s1?.claimCapDenominator === eligible && eligible === 2,
      JSON.stringify(s1));
    // The claim records its tier at claim time (API + raw row agree).
    const convRow = c.withDb((db) => db.prepare('SELECT * FROM conversions WHERE id = ?').get(cv1.json.conversion.id));
    check('E4 claim row records tier at claim time (band 2, 2500bps, $0.15)',
      convRow?.price_band === 2 && convRow?.price_multiplier_bps === 2500 && convRow?.price_usd === '0.15',
      JSON.stringify(convRow));
    const viaApi = (await getConversions('?season=1')).conversions?.[0];
    check('E4 getconversions exposes the claim tier (priceBand 2, 2500bps, $0.15)',
      viaApi?.priceBand === 2 && viaApi?.priceMultiplierBps === 2500 && viaApi?.priceUsd === '0.15',
      JSON.stringify(viaApi));
    // The dry run shows the same tier before the claim is made (body
    // field dry_run: true — a query param would execute the real path).
    const dry = await c.api('/api/requestconversion', { name: CONV.name, secretToken: CONV.token, idempotencyKey: uid('cv'), points: 20, dry_run: true });
    check('E4 dry run shows the claim-time tier (band 2, 2500bps, $0.15)',
      dry.json.ok === true && dry.json.dry_run === true && dry.json.priceBand === 2 && dry.json.priceMultiplierBps === 2500 && dry.json.priceUsd === '0.15',
      JSON.stringify(dry.json).slice(0, 200));
    check('E4 dry run creates no claim (still 1 conversion row)',
      c.withDb((db) => db.prepare('SELECT COUNT(*) c FROM conversions').get().c) === 1);

    // ---- Refill validation (safeguard 3) ----
    const noDate = await recordRefill(founder, { amountTokens: 5000 });
    check('E4 refill without refilledAt -> MISSING_FIELD:refilledAt (400)', noDate.status === 400 && noDate.json.error === 'MISSING_FIELD:refilledAt', JSON.stringify(noDate.json).slice(0, 120));
    const future = await recordRefill(founder, { amountTokens: 5000, refilledAt: '2999-01-01' });
    check('E4 refill with a future date -> INVALID_REFILL_DATE', future.json.error === 'INVALID_REFILL_DATE', JSON.stringify(future.json).slice(0, 120));
    const badAmt = await recordRefill(founder, { amountTokens: 0, refilledAt: '2026-12-11' });
    check('E4 refill with amount 0 -> INVALID_REFILL_AMOUNT', badAmt.json.error === 'INVALID_REFILL_AMOUNT', JSON.stringify(badAmt.json).slice(0, 120));
    const notFounder = await recordRefill(CONV, { amountTokens: 5000, refilledAt: '2026-12-11' });
    check('E4 refill by a non-founder -> RECORD_REFILL_FOUNDER_ONLY (403)', notFounder.status === 403 && notFounder.json.error === 'RECORD_REFILL_FOUNDER_ONLY', JSON.stringify(notFounder.json).slice(0, 120));
    const good = await recordRefill(founder, { amountTokens: 5000, refilledAt: '2026-12-11', txSignature: 'TXTEST-E4-REFILL-1', note: 'test refill' });
    check('E4 valid refill recorded (explicit ISO date, season 1)',
      good.json.ok === true && good.json.refill?.amountTokens === 5000 && good.json.refill?.refilledAt === '2026-12-11T00:00:00.000Z' && good.json.refill?.season === 1 && good.json.refill?.txSignature === 'TXTEST-E4-REFILL-1',
      JSON.stringify(good.json.refill));
    const refillKey = uid('rf');
    const r1 = await recordRefill(founder, { amountTokens: 100, refilledAt: '2026-12-11' }, refillKey);
    const r2 = await recordRefill(founder, { amountTokens: 100, refilledAt: '2026-12-11' }, refillKey);
    check('E4 refill idempotency: same key replays the same refill (no duplicate)',
      r1.json.ok === true && r2.json.ok === true && r1.json.refill?.id === r2.json.refill?.id,
      JSON.stringify({ r1: r1.json.refill, r2: r2.json.refill }));
    const dryRefill = await recordRefill(founder, { amountTokens: 999, refilledAt: '2026-12-11', dry_run: true });
    check('E4 refill dry_run validates only (no row, wouldRecord, season stamped)',
      dryRefill.json.ok === true && dryRefill.json.dry_run === true && dryRefill.json.wouldRecord === true && dryRefill.json.refill?.amountTokens === 999 && dryRefill.json.refill?.refilledAt === '2026-12-11T00:00:00.000Z' && dryRefill.json.refill?.season === 1,
      JSON.stringify(dryRefill.json.refill));
    const dryNotFounder = await recordRefill(CONV, { amountTokens: 999, refilledAt: '2026-12-11', dry_run: true });
    check('E4 refill dry_run by a non-founder still 403', dryNotFounder.status === 403 && dryNotFounder.json.error === 'RECORD_REFILL_FOUNDER_ONLY', JSON.stringify(dryNotFounder.json).slice(0, 120));
    const bRef = await board();
    check('E4 refill visible in getboard stats.conversionRefills (2 refills)',
      Array.isArray(bRef.stats.conversionRefills) && bRef.stats.conversionRefills.length === 2,
      JSON.stringify(bRef.stats.conversionRefills));
    check('E4 refill visible in the season record, pool unchanged (30000)',
      bRef.stats.conversionSeason?.refills?.length === 2 && bRef.stats.conversionSeason?.poolTokens === 30000,
      JSON.stringify(bRef.stats.conversionSeason?.refills));

    // ---- Grant quartered in band 2, never topped up (safeguard 4/5) ----
    const G1 = await reg('C-G1');
    check('E4 grant in band-2 season is 12P (50 x 0.25, floor)', pendingGrant('C-G1') === 12, `grant=${pendingGrant('C-G1')}`);
    // Rollover to band 0: cancel the claim, close season 1, set $0.001.
    check('E4 cancel season-1 claim', (await cancelConv(CONV, cv1.json.conversion.id)).json.ok === true);
    const close1 = await closeSeason(FT);
    check('E4 close season 1 (0 claimed, 0 sent)', close1.json.ok === true && close1.json.season?.totalClaimedPoints === 0 && close1.json.season?.totalSentTokens === 0, JSON.stringify(close1.json).slice(0, 200));
    await setPrice('0.001', { seasonClaimCapPoints: null });
    const cv2 = await reqConv(CONV, 20);
    check('E4 claim starts season 2 (band 0)', cv2.json.ok === true && cv2.json.conversion?.season === 2, JSON.stringify(cv2.json).slice(0, 120));
    const s2 = (await board()).stats.conversionSeason;
    check('E4 season 2 snapshot: band 0, cap cleared (null), fallback published',
      s2?.band === 0 && s2?.multiplierBps === 10000 && s2?.claimCapPoints === null && s2?.staleFeedFallback === 'KEEP_PREVIOUS_BAND',
      JSON.stringify(s2));
    check('E4 quartered grant NOT topped up after rollover (G1 still 12P)', pendingGrant('C-G1') === 12, `grant=${pendingGrant('C-G1')}`);
    const G2 = await reg('C-G2');
    check('E4 new grant in band-0 season is 50P', pendingGrant('C-G2') === 50, `grant=${pendingGrant('C-G2')}`);
    // The old claim's tier never changed, the new claim records band 0.
    const oldRow = c.withDb((db) => db.prepare('SELECT * FROM conversions WHERE id = ?').get(cv1.json.conversion.id));
    check('E4 cancelled season-1 claim still records band 2 (no retroactive change)',
      oldRow?.price_band === 2 && oldRow?.price_multiplier_bps === 2500 && oldRow?.status === 'cancelled',
      JSON.stringify(oldRow));
    const newRow = c.withDb((db) => db.prepare('SELECT * FROM conversions WHERE id = ?').get(cv2.json.conversion.id));
    check('E4 season-2 claim records band 0 (2500 -> 10000bps is the new claim, not a rewrite)',
      newRow?.price_band === 0 && newRow?.price_multiplier_bps === 10000 && newRow?.price_usd === '0.001',
      JSON.stringify(newRow));
    void agentRow;
  } finally { await c.kill(); }
}

/* ================================================================== */
/* Boot E5 — safeguard 5 gate: a band rise is refused while the      */
/* dated-refill rule (conversion_refills table) is absent; a band    */
/* fall or flat set is never gated; restoring the table unblocks it.  */
/* ================================================================== */
{
  const c = await boot(3165, 'gate', {
    AGENTEX_PRICE_FEED_DISABLED: '1',
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  });
  try {
    check('E5 server boots', c.up);
    const { setPrice, board } = makeClient(c);
    c.withDb((db) => db.exec('DROP TABLE conversion_refills'));
    const rise = await setPrice('0.15');
    check('E5 band rise with the refill rule absent -> BAND_RISE_REQUIRES_REFILL_RULE (409)',
      rise.status === 409 && rise.json.error === 'BAND_RISE_REQUIRES_REFILL_RULE', JSON.stringify(rise.json).slice(0, 160));
    const flat = await setPrice('0.001');
    check('E5 band-0 set with the rule absent is NOT gated (no rise)', flat.json.ok === true && flat.json.price?.band === 0, JSON.stringify(flat.json.price));
    c.withDb((db) => db.exec(`CREATE TABLE IF NOT EXISTS conversion_refills (
      id INTEGER PRIMARY KEY AUTOINCREMENT, amount_tokens INTEGER NOT NULL, tx_signature TEXT,
      refilled_at TEXT NOT NULL, season INTEGER, recorded_at TEXT NOT NULL,
      recorded_by TEXT NOT NULL, note TEXT)`));
    const rise2 = await setPrice('0.15');
    check('E5 band rise allowed once the refill rule is restored', rise2.json.ok === true && rise2.json.price?.band === 2, JSON.stringify(rise2.json.price));
    const b = await board();
    check('E5 getboard works again after the table is restored', b.ok === true && b.stats?.conversionRefills?.length === 0);
  } finally { await c.kill(); }
}

console.log(failures === 0 ? `\nE2E E-4 SAFEGUARDS: ALL ${checks} PASS` : `\nE2E E-4 SAFEGUARDS: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
