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
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  const c = await boot(3129, 'bands');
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
    AGENTEX_PROMO_SKIP_FETCH: '1',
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

console.log(failures === 0 ? `\nE2E PRICE TIER: ALL ${checks} PASS` : `\nE2E PRICE TIER: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
