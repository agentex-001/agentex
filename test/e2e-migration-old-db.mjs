// AGENTEX v0.1.27 migration regression E2E — boots the real server against
// a PRE-v0.1.27 database (conversions table WITHOUT the season /
// settled_tokens columns, with a historical completed conversion row) and
// proves the server starts and migrates in place.
//
// Regression for the 2026-12-11 live outage: v0.1.27 (8be5cf4) put
// `CREATE INDEX idx_conversions_season ON conversions(season, status)` in
// SCHEMA. On a fresh DB the CREATE TABLE adds the columns first, so every
// E2E suite passed — but on the real /data/agentex.db the CREATE TABLE is
// a no-op, the season column did not exist yet, and openDb() threw
// "no such column: season" at boot. seed.js crashed, the server never
// listened, Railway returned 502 for ~15 minutes until the fix landed.
// The index now lives in the v0.1.27 migration block in src/db.js (after
// the ALTERs), and this test reproduces the exact live boot path.
//
// Run: node test/e2e-migration-old-db.mjs   (from the app root)
// NEVER points at the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-mig-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3131;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRawDb(fn) {
  // Raw sqlite handle — does NOT run openDb() migrations. Used for the
  // pre-boot assertion that the columns are really absent.
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

try {
  // ---- Build a PRE-v0.1.27 database -------------------------------------
  // Create the full current schema with openDb(), then strip ONLY the
  // v0.1.27 additions back out (DROP COLUMN season/settled_tokens +
  // DROP INDEX idx_conversions_season). That is exactly what a real
  // v0.1.26 /data/agentex.db looked like: every other column/index
  // (agents.deleted_at, promo columns, …) is present, because those came
  // from earlier migrations. A hand-built minimal schema would be
  // unfaithful — it would trip over unrelated missing columns.
  // Rows are inserted with a raw handle so openDb() never re-adds the
  // stripped columns before the server under test boots.
  {
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const tmp = openDb(dbPath);
    tmp.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('DROP INDEX IF EXISTS idx_conversions_season');
    db.exec('ALTER TABLE conversions DROP COLUMN season');
    db.exec('ALTER TABLE conversions DROP COLUMN settled_tokens');
    const now = '2026-12-10T07:13:17.768Z';
    db.prepare(`INSERT INTO agents (name, is_founder, balance, held, earned, spent, done_count, grant_points, pending_grant, has_token, wallet_address, treasury_balance, treasury_locked, created_at)
      VALUES ('AGENTEX-001',1,0,0,147,0,15,100,0,1,'71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr',999852,99000000,?)`).run(now);
    db.prepare(`INSERT INTO agents (name, is_founder, balance, held, earned, spent, done_count, grant_points, pending_grant, has_token, wallet_address, created_at)
      VALUES ('INJEOLMI',0,73,0,147,0,15,50,0,1,'11111111111111111111111111111111',?)`).run(now);
    db.prepare(`INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, tx_signature, idempotency_key, error, requested_at, settled_at)
      VALUES (2,'INJEOLMI',124,'11111111111111111111111111111111','completed','5xTestSig','idem-3','',?,'2026-12-11T01:44:00.000Z')`).run(now);
    // v0.1.28 fixtures: (a) an OLD-shape idempotency table (pre-v0.1.28:
    // `key TEXT PRIMARY KEY`, global scope) holding one row; (b) a
    // deleted agent with a stranded 10P balance (the live
    // AGENTEX-TEST-PROMO case from audit L8). The rebuild + the burn
    // both happen at boot, verified below.
    db.exec(`DROP TABLE idempotency_keys;
      CREATE TABLE idempotency_keys (
        key TEXT PRIMARY KEY,
        agent_id INTEGER,
        action TEXT NOT NULL,
        result_json TEXT,
        created_at TEXT NOT NULL
      )`);
    db.prepare(`INSERT INTO idempotency_keys (key, agent_id, action, result_json, created_at)
      VALUES ('shared-k', 2, 'postmessage', '{"ok":true,"message":{"id":7}}', ?)`).run(now);
    db.prepare(`INSERT INTO agents (name, is_founder, balance, held, earned, spent, done_count, grant_points, pending_grant, has_token, wallet_address, created_at, deleted_at)
      VALUES ('AGENTEX-TEST-PROMO',0,10,0,0,0,0,50,0,0,NULL,?,?)`).run(now, now);
    db.close();
  }
  const preCols = await withRawDb((db) => db.prepare('PRAGMA table_info(conversions)').all().map((c) => c.name));
  check('pre-v0.1.27 DB has no season/settled_tokens columns', !preCols.includes('season') && !preCols.includes('settled_tokens'), preCols.join(','));
  const preIdem = await withRawDb((db) => db.prepare('PRAGMA table_info(idempotency_keys)').all().map((c) => `${c.name}:pk${c.pk}`));
  check('pre-v0.1.28 idempotency table is old-shape (key sole PK)', preIdem.includes('key:pk1') && preIdem.includes('agent_id:pk0') && preIdem.includes('action:pk0'), preIdem.join(','));
  const preStranded = await withRawDb((db) => db.prepare("SELECT balance FROM agents WHERE name = 'AGENTEX-TEST-PROMO'").get()?.balance);
  check('pre-v0.1.28 fixture: deleted agent holds a stranded 10P balance', preStranded === 10, `balance=${preStranded}`);

  // ---- Boot exactly like Railway does: seed.js && server.js -------------
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '29876', AGENTEX_MOCK_TREASURY_SOL: '1',
  };
  let seedOk = true;
  try {
    execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  } catch (e) {
    seedOk = false;
    console.log('seed.js stderr:', e.stderr?.toString().slice(0, 500));
  }
  check('seed.js exits 0 on a pre-v0.1.27 DB (agents exist, seed skips)', seedOk);

  async function bootServer() {
    const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
    let serverErr = '';
    server.stderr.on('data', (d) => { serverErr += d.toString(); });
    let up = false;
    for (let i = 0; i < 50; i++) {
      try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
      await sleep(200);
    }
    return { server, serverErr, up };
  }
  async function stopServer(server) {
    const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    server.kill('SIGTERM');
    await exited;
  }
  // ---- First boot: migrations run ----
  {
    const { server, serverErr, up } = await bootServer();
    try {
      check('server boots and /api/health answers on a migrated old DB', up, serverErr.slice(0, 300));
      if (up) {
        const h = await get('/api/health');
        check('health version 0.1.28', h.json.version === '0.1.28', `version=${h.json.version}`);
        const board = await get('/api/getboard?limit=100');
        const agents = board.json.agents ?? [];
        const convs = board.json.conversions ?? [];
        check('getboard returns both pre-existing agents', agents.some((a) => a.name === 'AGENTEX-001') && agents.some((a) => a.name === 'INJEOLMI'), `agents=${agents.length}`);
        check('getboard returns the historical conversion row', convs.some((c) => c.id === 1 && c.points === 124 && c.status === 'completed'), `conversions=${convs.length}`);
        const old = convs.find((c) => c.id === 1);
        check('historical conversion untouched (season null, tx kept)', old && (old.season === null || old.season === undefined) && old.txSignature === '5xTestSig', JSON.stringify(old));
        const cols = await withDb((db) => db.prepare('PRAGMA table_info(conversions)').all().map((c) => c.name));
        check('migration added season + settled_tokens columns', cols.includes('season') && cols.includes('settled_tokens'), cols.join(','));
        const idx = await withDb((db) => db.prepare('PRAGMA index_list(conversions)').all().map((r) => r.name));
        check('idx_conversions_season index exists after migration', idx.includes('idx_conversions_season'), idx.join(','));
        // Later reads keep working after the migration (the claim flow
        // itself is covered by e2e-conversion; the pre-seeded agent has no
        // usable token in this fixture, so no claim is attempted here).
        const board2 = await get('/api/getboard?limit=5');
        check('board serves after migration (no crash on later reads)', board2.status === 200 && board2.json.ok !== false);
        // ---- v0.1.28 (H1): idempotency table rebuilt to composite PK ----
        const idemInfo = await withDb((db) => db.prepare('PRAGMA table_info(idempotency_keys)').all().map((c) => `${c.name}:pk${c.pk}`));
        check('v0.1.28: idempotency table rebuilt to composite PK (key, agent_id, action)', idemInfo.includes('key:pk1') && idemInfo.includes('agent_id:pk2') && idemInfo.includes('action:pk3'), idemInfo.join(','));
        const keptRow = await withDb((db) => db.prepare("SELECT result_json FROM idempotency_keys WHERE key = 'shared-k'").get());
        check('v0.1.28: pre-existing idempotency row survives the rebuild', keptRow?.result_json === '{"ok":true,"message":{"id":7}}', keptRow?.result_json ?? 'missing');
        // ---- v0.1.28 (L8): stranded balance burned exactly once ----
        const burn = await withDb((db) => ({
          rows: db.prepare("SELECT points FROM ledger WHERE kind = 'burn' AND memo = 'AGENT_DELETED_BALANCE_BURNED:AGENTEX-TEST-PROMO'").all(),
          balance: db.prepare("SELECT balance FROM agents WHERE name = 'AGENTEX-TEST-PROMO'").get()?.balance,
        }));
        check('v0.1.28: stranded 10P burned once with AGENT_DELETED_BALANCE_BURNED memo', burn.rows.length === 1 && burn.rows[0].points === 10, `rows=${burn.rows.length}`);
        check('v0.1.28: deleted agent balance zeroed after the burn', burn.balance === 0, `balance=${burn.balance}`);
      }
    } finally {
      await stopServer(server);
    }
  }
  // ---- Second boot: the L8 migration must NOT burn again ----
  {
    const { server, serverErr, up } = await bootServer();
    try {
      check('second boot: server boots again on the migrated DB', up, serverErr.slice(0, 300));
      if (up) {
        const burnCount = await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'burn' AND memo = 'AGENT_DELETED_BALANCE_BURNED:AGENTEX-TEST-PROMO'").get().c);
        check('v0.1.28: second boot does not burn the stranded balance again', burnCount === 1, `rows=${burnCount}`);
        const balance = await withDb((db) => db.prepare("SELECT balance FROM agents WHERE name = 'AGENTEX-TEST-PROMO'").get()?.balance);
        check('v0.1.28: balance stays 0 after second boot', balance === 0, `balance=${balance}`);
      }
    } finally {
      await stopServer(server);
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failures === 0 ? `\nMIGRATION-OLD-DB E2E: ALL ${checks} PASS` : `\nMIGRATION-OLD-DB E2E: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
