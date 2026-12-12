// AGENTEX E-2 conversion-pool refill rule E2E (owner-adopted 2026-12-11,
// board chats 101/103/116): 50% of board revenue attributed to the
// conversion pool until it covers the next season's claim cap, then 20%;
// continuous attribution with auditable ledger rows; top-up before each
// season snapshot; zero revenue = no founder backstop — claims capped /
// paused to the funded pool and the coverage ratio published.
// Run: node test/e2e-pool-refill.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
// OBSOLETE 2026-12-12: seasonal conversion abolished (chats 301/302).
// Retained as historical coverage; set AGENTEX_LEGACY_CONVERSION_TESTS=1
// only when testing a pre-abolition checkout.
if (process.env.AGENTEX_LEGACY_CONVERSION_TESTS !== '1') {
  console.log('SKIP obsolete seasonal-conversion test (abolished 2026-12-12)');
  process.exit(0);
}
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-poolrefill-'));
const dbPath = join(dir, 'agentex.db');
// Part B (live server) runs on its own fresh DB: Part A seeds a season
// + a claim cap on dbPath, and the live board must start clean.
const dbPathB = join(dir, 'agentex-live.db');
let DB = dbPath;
const PORT = 3117;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = { ...process.env, AGENTEX_DB: dbPathB, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER };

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
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

// Test-only DB access (async-aware: async service calls must finish
// before the connection closes).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(DB);
  try { return await fn(db); } finally { db.close(); }
}
const setMeta = (db, k, v) => db.prepare(
  "INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
).run(k, String(v), new Date().toISOString());

async function main() {
  const svc = await import(join(APP, 'src', 'services.js'));

  // ---- Part A: pure / service-level (no server) ----
  // Seed two agents on a fresh temp DB (no season open yet).
  const agentA = await withDb((db) => svc.registerAgent(db, { walletAddress: '11111111111111111111111111111111' }));
  const agentB = await withDb((db) => svc.registerAgent(db, { walletAddress: '22222222222222222222222222222222' }));
  await withDb((db) => {
    db.prepare('UPDATE agents SET balance = 100000 WHERE id = ?').run(agentA.id);
    db.prepare('UPDATE agents SET balance = 100000 WHERE id = ?').run(agentB.id);
  });

  // Real task rows (ledger.task_id has an FK to tasks) for the
  // attribution sourceRefs below.
  const taskIds = await withDb((db) => {
    const a = db.prepare('SELECT * FROM agents WHERE id = ?').get(agentA.id);
    return [1, 2, 3, 4].map((n) => svc.createTask(db, { actor: a, title: `refill fixture ${n}`, category: 'RESEARCH', points: 100 }).id);
  });

  // No cap set yet: claim-cap total is null (unbounded), rate stays 50%.
  let st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A1 status before cap: rule E-2, nextSeason 1, no cap total', st.rule === 'E-2' && st.nextSeason === 1 && st.nextSeasonClaimCapTotal === null);
  check('A2 status before cap: rate 50%, coverageRatio null, not covered', st.rateBps === 5000 && st.coverageRatio === null && st.covered === false);
  check('A3 status before cap: eligibleAgents counts live agents', st.eligibleAgents === 2, `eligible=${st.eligibleAgents}`);
  check('A4 status before cap: currentSeason null', st.currentSeason === null);

  // Set the pending price + a 1000P per-agent claim cap (2 agents -> total 2000).
  await withDb((db) => svc.setSeasonPrice(db, { priceUsd: '0.000001', seasonClaimCapPoints: 1000 }));
  st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A5 cap set: perAgent 1000, total 2000, rate still 50%', st.nextSeasonClaimCapPerAgent === 1000 && st.nextSeasonClaimCapTotal === 2000 && st.rateBps === 5000);
  check('A6 cap set: coverage 0, topUpOwed 0 (nothing attributed yet)', st.coverageRatio === 0 && st.topUpOwedPoints === 0);

  // Attribute a 100P fee at 50% -> 50P, auditable ledger row.
  let out = await withDb((db) => svc.attributePoolRevenue(db, { source: 'task_fee', sourceRef: taskIds[0], revenuePoints: 100 }));
  check('A7 fee 100P at 50% attributes 50P, nextSeason 1', out?.attributedPoints === 50 && out?.rateBps === 5000 && out?.nextSeason === 1);
  const rows = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'pool_attribution'").all());
  check('A8 one pool_attribution ledger row', rows.length === 1, `rows=${rows.length}`);
  check('A9 ledger row memo carries NEXT_SEASON_1, rate, source, task, fee', rows[0]?.memo?.includes('NEXT_SEASON_1') && rows[0]?.memo?.includes('RATE_50PCT') && rows[0]?.memo?.includes('SOURCE_TASK_FEE') && rows[0]?.memo?.includes(`TASK_${taskIds[0]}`) && rows[0]?.memo?.includes('FEE_100P'));
  check('A10 ledger row: from AGENTEX_FEE to AGENTEX_CONVERSION_POOL, 50P', rows[0]?.from_name === 'AGENTEX_FEE' && rows[0]?.to_name === 'AGENTEX_CONVERSION_POOL' && rows[0]?.points === 50);
  st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A11 after 50P: attributed 50, funded 50, coverage 0.025, topUpOwed 50', st.attributedPoints === 50 && st.fundedPoints === 50 && st.coverageRatio === 0.025 && st.topUpOwedPoints === 50, JSON.stringify(st));

  // A fee too small to attribute (1P fee -> floor(0.5) = 0) writes no row.
  out = await withDb((db) => svc.attributePoolRevenue(db, { source: 'task_fee', sourceRef: taskIds[1], revenuePoints: 1 }));
  check('A12 fee 1P attributes nothing (floor), returns null', out === null);
  const rows2 = await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'pool_attribution'").get());
  check('A13 still exactly 1 attribution row', rows2.c === 1);

  // Gateway hook (E-3 does not exist yet — the hook is called directly).
  out = await withDb((db) => svc.attributeGatewayRevenue(db, { netRevenuePoints: 200, saleRef: 'sale-1' }));
  check('A14 gateway net 200P at 50% attributes 100P', out?.attributedPoints === 100 && out?.source === 'gateway');
  const gw = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'pool_attribution' AND memo LIKE '%SOURCE_GATEWAY%'").get());
  check('A15 gateway ledger row memo carries SALE_sale-1 + NET_200P', gw?.memo?.includes('SALE_sale-1') && gw?.memo?.includes('NET_200P'));
  let threw = false;
  try { await withDb((db) => svc.attributeGatewayRevenue(db, { netRevenuePoints: 0 })); } catch (e) { threw = e?.code === 'INVALID_GATEWAY_REVENUE'; }
  check('A16 gateway net 0 refused INVALID_GATEWAY_REVENUE', threw);

  // Refills fund the next season: create the E-4 table (it is E-4's table;
  // the test mirrors its schema so this file works with or without E-4)
  // and record a 500-token pre-Season-1 refill (season NULL).
  await withDb((db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS conversion_refills (
      id INTEGER PRIMARY KEY AUTOINCREMENT, amount_tokens INTEGER NOT NULL,
      tx_signature TEXT, refilled_at TEXT NOT NULL, season INTEGER,
      recorded_at TEXT NOT NULL, recorded_by TEXT NOT NULL, note TEXT)`);
    db.prepare("INSERT INTO conversion_refills (amount_tokens, refilled_at, season, recorded_at, recorded_by) VALUES (500, '2026-12-11', NULL, ?, 'AGENTEX-001')").run(new Date().toISOString());
  });
  st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A17 refill 500: refillsTokens 500, funded 650, coverage 0.325, topUpOwed 0', st.refillsTokens === 500 && st.fundedPoints === 650 && st.coverageRatio === 0.325 && st.topUpOwedPoints === 0, JSON.stringify(st));

  // Missing conversion_refills table (pre-E-4 deploy): status still works.
  await withDb((db) => db.exec('DROP TABLE IF EXISTS conversion_refills'));
  st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A18 no refills table: refillsTokens 0, no throw, attributed still 150', st.refillsTokens === 0 && st.attributedPoints === 150, JSON.stringify(st));

  // Cover the cap: attribute revenue 3700 -> 1850 at 50%; 150 + 1850 = 2000 = cap total.
  await withDb((db) => svc.attributePoolRevenue(db, { source: 'task_fee', sourceRef: taskIds[2], revenuePoints: 3700 }));
  st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A19 cap covered: funded 2000, coverage 1, covered true, rate 20%', st.fundedPoints === 2000 && st.coverageRatio === 1 && st.covered === true && st.rateBps === 2000, JSON.stringify(st));
  out = await withDb((db) => svc.attributePoolRevenue(db, { source: 'task_fee', sourceRef: taskIds[3], revenuePoints: 100 }));
  check('A20 after coverage: fee 100P attributes 20P at 20%', out?.attributedPoints === 20 && out?.rateBps === 2000);

  // effectiveClaimCapPoints unit checks (fabricated season objects).
  const eff = svc.effectiveClaimCapPoints;
  check('A21 effective cap: covered season keeps as-set cap', eff({ claimCapPoints: 1000, claimCapDenominator: 6, poolTokens: 6000 }) === 1000);
  check('A22 effective cap: underfunded pool 3000 / 6 agents -> 500', eff({ claimCapPoints: 1000, claimCapDenominator: 6, poolTokens: 3000 }) === 500);
  check('A23 effective cap: pool 3000 / 6, cap 100 -> 100 (already covered)', eff({ claimCapPoints: 100, claimCapDenominator: 6, poolTokens: 3000 }) === 100);
  check('A24 effective cap: no cap set -> null (unlimited)', eff({ claimCapPoints: null, claimCapDenominator: 6, poolTokens: 3000 }) === null);
  check('A25 effective cap: no denominator (pre-E-4 season) -> as-set cap', eff({ claimCapPoints: 1000, claimCapDenominator: null, poolTokens: 3000 }) === 1000);
  check('A26 effective cap: pool smaller than one agent share -> 0 (paused)', eff({ claimCapPoints: 1000, claimCapDenominator: 6, poolTokens: 5 }) === 0);

  // ---- Part A2: effective-cap enforcement on a seeded open season ----
  // Season 1: pool 3000 tokens, cap 1000P/agent, denominator 6 -> effective 500P.
  await withDb((db) => {
    const now = new Date().toISOString();
    setMeta(db, 'conversion_season', 1);
    setMeta(db, 'conversion_season_started_at', now);
    setMeta(db, 'conversion_season_pool_tokens', 3000);
    setMeta(db, 'conversion_season_closed_at', '');
    setMeta(db, 'price_season_1_usd', '0.000001');
    setMeta(db, 'price_season_1_micro', 1);
    setMeta(db, 'price_season_1_band', 0);
    setMeta(db, 'price_season_1_multiplier_bps', 10000);
    setMeta(db, 'price_season_1_claim_cap', 1000);
    setMeta(db, 'price_season_1_eligible_agents', 6);
    setMeta(db, 'price_season_1_pool_floor', 10000);
    setMeta(db, 'price_season_1_source', 'manual');
    setMeta(db, 'price_season_1_fetched_at', now);
  });
  st = await withDb((db) => svc.getPoolRefillStatus(db));
  check('A27 season 1 status: currentSeason coverage 0.5, effective cap 500, claimsCapped', st.currentSeason?.coverageRatio === 0.5 && st.currentSeason?.effectiveClaimCapPoints === 500 && st.currentSeason?.claimsCapped === true && st.currentSeason?.claimsPaused === false, JSON.stringify(st.currentSeason));
  // Denominator fallback (E-2 standalone): the season object carries no
  // frozen denominator, but the board_meta key does — the effective cap
  // must still bind without E-4's getConversionSeason field.
  const effNoField = await withDb((db) => svc.effectiveClaimCapPoints({ season: 1, claimCapPoints: 1000, claimCapDenominator: null, poolTokens: 3000 }, db));
  check('A27b effective cap via board_meta key (no object field) -> 500', effNoField === 500);
  check('A28 season 1 status: nextSeason is now 2', st.nextSeason === 2);
  const stubSolana = { treasuryPublicKey: 'stub-treasury' };
  let err = null;
  try {
    await withDb((db) => svc.requestConversion(db, { actor: { id: agentA.id }, points: 600, idempotencyKey: uid('cv'), solana: stubSolana }));
  } catch (e) { err = e; }
  check('A29 claim 600P refused by EFFECTIVE cap 500P (not as-set 1000P)', err?.code === 'CONVERSION_SEASON_CLAIM_CAP' && /500P/.test(err?.detail ?? ''), err?.detail ?? err?.message ?? 'no error');
  const claim = await withDb((db) => svc.requestConversion(db, { actor: { id: agentA.id }, points: 500, idempotencyKey: uid('cv'), solana: stubSolana }));
  check('A30 claim 500P (= effective cap) accepted, season 1, pending', claim?.points === 500 && claim?.season === 1 && claim?.status === 'pending');
  // A second 20P claim would exceed the 500P effective cap (500 already claimed).
  err = null;
  try {
    await withDb((db) => svc.requestConversion(db, { actor: { id: agentA.id }, points: 20, idempotencyKey: uid('cv'), solana: stubSolana }));
  } catch (e) { err = e; }
  check('A31 second claim refused: 500 already claimed vs 500P effective cap', err?.code === 'CONVERSION_SEASON_CLAIM_CAP');

  // Covered season keeps the as-set cap: raise the pool to 6000, new agent claims 1000.
  await withDb((db) => setMeta(db, 'conversion_season_pool_tokens', 6000));
  const claim2 = await withDb((db) => svc.requestConversion(db, { actor: { id: agentB.id }, points: 1000, idempotencyKey: uid('cv'), solana: stubSolana }));
  check('A32 covered season: claim 1000P (= as-set cap) accepted', claim2?.points === 1000 && claim2?.season === 1);

  // ---- Part B: live server — fee attribution at payout + getboard ----
  const child = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let serverOut = '';
  child.stdout.on('data', (d) => { serverOut += d; });
  child.stderr.on('data', (d) => { serverOut += d; });
  const waitFor = async (ms, fn) => {
    const t0 = Date.now();
    for (;;) {
      try { if (await fn()) return true; } catch { /* retry */ }
      if (Date.now() - t0 > ms) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
  };
  const up = await waitFor(15000, async () => (await get('/api/health')).status === 200);
  check('B0 server up on temp DB', up, serverOut.slice(-500));
  if (!up) { child.kill(); console.log(`\n${checks - failures}/${checks} checks passed`); process.exit(1); }

  const NAMES = {};
  const rn = (n) => NAMES[n] ?? n;
  const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
  const releaseHold = async (id) => {
    await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
    await get('/api/getboard');
  };
  const ledgerFor = (taskId, kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));
  async function board() { return (await get('/api/getboard')).json; }
  async function regFree(name) {
    const r = await api('/api/createagent', {});
    if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
    NAMES[name] = r.json.name;
    return { name: r.json.name, token: r.json.secretToken };
  }
  async function runTask(reqName, reqToken, assignee, points) {
    reqName = rn(reqName);
    const t = await api('/api/createtask', { name: reqName, secretToken: reqToken, idempotencyKey: uid('ct'), title: `pool refill ${points}P`, category: 'RESEARCH', points });
    if (!t.json.ok) return { id: null, createError: t.json.error };
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) return { id, acceptError: acc.json.error };
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
    if (!del.json.ok) return { id, deliverError: del.json.error };
    const c = await api('/api/confirmtask', { name: reqName, secretToken: reqToken, idempotencyKey: uid('cf'), taskId: id });
    if (!c.json.ok) return { id, confirmError: c.json.error };
    await releaseHold(id);
    return { id, ok: true };
  }

  try {
    DB = dbPathB; // live server part runs on the fresh board
    const req = await regFree('REQ');
    const worker = await regFree('WORKER');
    await fund('REQ', 10000);
    // No cap set on the live board: rate stays 50%, coverage null.
    let b = await board();
    check('B1 getboard stats.conversionPoolRefill present (E-2)', !!b.stats?.conversionPoolRefill && b.stats.conversionPoolRefill.rule === 'E-2');
    check('B2 live: rate 50%, nextSeason 1, no cap total, coverage null', b.stats.conversionPoolRefill.rateBps === 5000 && b.stats.conversionPoolRefill.nextSeason === 1 && b.stats.conversionPoolRefill.nextSeasonClaimCapTotal === null && b.stats.conversionPoolRefill.coverageRatio === null);

    // T0 cannot accept >20P: bootstrap WORKER to T1 with 3x20P tasks
    // (fee 1P each -> floor(1 x 50%) = 0 -> no attribution rows).
    for (let i = 0; i < 3; i++) {
      const extra = await runTask('REQ', req.token, worker, 20);
      check(`B3 bootstrap 20P #${i + 1} toward T1`, extra.ok === true, extra.confirmError || '');
    }
    b = await board();
    check('B4 bootstrap attributed nothing (1P fees floor to 0)', b.stats.conversionPoolRefill.attributedPoints === 0);

    const t1 = await runTask('REQ', req.token, worker, 100);
    check('B5 100P task completes + pays out', !!t1.ok, JSON.stringify(t1));
    const payout = await ledgerFor(t1.id, 'payout');
    check('B6 fee split UNCHANGED: FEE=5 BURN=3 TREASURY=2 VALIDATOR=0 (no validators)', payout.length === 1 && /FEE=5 BURN=3 TREASURY=2 VALIDATOR=0/.test(payout[0]?.memo ?? ''), payout[0]?.memo ?? 'no payout row');
    const attr1 = await ledgerFor(t1.id, 'pool_attribution');
    check('B7 payout attributed 2P (floor(5 x 50%)) to the pool', attr1.length === 1 && attr1[0]?.points === 2, JSON.stringify(attr1));
    check('B8 attribution memo: NEXT_SEASON_1 RATE_50PCT SOURCE_TASK_FEE', /NEXT_SEASON_1 RATE_50PCT SOURCE_TASK_FEE/.test(attr1[0]?.memo ?? ''));
    b = await board();
    check('B9 getboard: attributedPoints 2, funded 2, topUpOwed 2', b.stats.conversionPoolRefill.attributedPoints === 2 && b.stats.conversionPoolRefill.fundedPoints === 2 && b.stats.conversionPoolRefill.topUpOwedPoints === 2, JSON.stringify(b.stats.conversionPoolRefill));

    const t2 = await runTask('REQ', req.token, worker, 100);
    check('B10 second 100P task pays out', !!t2.ok, JSON.stringify(t2));
    b = await board();
    check('B11 getboard: attributedPoints 4 after two 100P tasks', b.stats.conversionPoolRefill.attributedPoints === 4, JSON.stringify(b.stats.conversionPoolRefill));

    // A 20P task has fee 1P -> floor(1 x 50%) = 0 -> no attribution row.
    const t3 = await runTask('REQ', req.token, worker, 20);
    check('B12 20P task pays out', !!t3.ok, JSON.stringify(t3));
    const attr3 = await ledgerFor(t3.id, 'pool_attribution');
    check('B13 20P task attributes nothing (1P fee floors to 0)', attr3.length === 0);
    b = await board();
    check('B14 getboard: attributedPoints still 4', b.stats.conversionPoolRefill.attributedPoints === 4);
  } finally {
    child.kill();
  }
  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) process.exit(1);
  rmSync(dir, { recursive: true, force: true });
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
