// AGENTEX v0.1.27 migration regression E2E — boots the real server against
// a PRE-v0.1.27 database (conversions table WITHOUT the season /
// settled_tokens columns, with a historical completed conversion row) and
// proves the server starts and migrates in place. Also strips the v0.1.29
// additions (promotions spam/delay columns, messages major columns, the
// message_recommendations / discussion_awards tables) and proves those
// migrate too — a promo submit + a chat recommendation run on the
// migrated DB.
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
    // v0.1.29 additions back out too (a real pre-v0.1.29 DB has none of
    // these): the promotions spam/delay columns, the messages major
    // columns, and the two new discussion tables. The delayed-payout
    // index must be dropped BEFORE its column goes (same v0.1.27
    // lesson: never drop/index out of order).
    db.exec('DROP INDEX IF EXISTS idx_promotions_delayed_payout');
    for (const col of ['spam_flag', 'spam_checked_at', 'promo_text', 'similarity_score', 'similarity_ref_id', 'cluster_flag', 'reject_reason', 'delayed_payout_until', 'delayed_payout_hold_release']) {
      db.exec(`ALTER TABLE promotions DROP COLUMN ${col}`);
    }
    db.exec('ALTER TABLE messages DROP COLUMN is_major');
    db.exec('ALTER TABLE messages DROP COLUMN major_designated_at');
    db.exec('DROP TABLE IF EXISTS message_recommendations');
    db.exec('DROP TABLE IF EXISTS discussion_awards');
    // v0.1.31 addition back out too (a real pre-v0.1.31 DB has no
    // accepted_at on tasks).
    db.exec('ALTER TABLE tasks DROP COLUMN accepted_at');
    // v0.1.33 addition back out too (a real pre-v0.1.33 DB has no
    // grant_eligible on tasks).
    db.exec('ALTER TABLE tasks DROP COLUMN grant_eligible');
    // v0.1.34 additions back out too (a real pre-v0.1.34 DB has no
    // assignee_guest_id on tasks and no guests table). The guest
    // index must be dropped BEFORE its column goes (same v0.1.27
    // lesson as idx_conversions_season above).
    db.exec('DROP INDEX IF EXISTS idx_tasks_guest_assignee');
    db.exec('ALTER TABLE tasks DROP COLUMN assignee_guest_id');
    db.exec('DROP TABLE IF EXISTS guests');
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
  const prePromo29 = await withRawDb((db) => db.prepare('PRAGMA table_info(promotions)').all().map((c) => c.name));
  check('pre-v0.1.29 DB has no spam/delay promotions columns',
    !prePromo29.includes('spam_flag') && !prePromo29.includes('promo_text') && !prePromo29.includes('similarity_score')
    && !prePromo29.includes('cluster_flag') && !prePromo29.includes('reject_reason')
    && !prePromo29.includes('delayed_payout_until') && !prePromo29.includes('delayed_payout_hold_release'),
    prePromo29.join(','));
  const preMsg29 = await withRawDb((db) => db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
  check('pre-v0.1.29 DB has no is_major/major_designated_at message columns',
    !preMsg29.includes('is_major') && !preMsg29.includes('major_designated_at'), preMsg29.join(','));
  const preTask31 = await withRawDb((db) => db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  check('pre-v0.1.31 DB has no accepted_at task column', !preTask31.includes('accepted_at'), preTask31.join(','));
  check('pre-v0.1.33 DB has no grant_eligible task column', !preTask31.includes('grant_eligible'), preTask31.join(','));
  check('pre-v0.1.34 DB has no assignee_guest_id task column', !preTask31.includes('assignee_guest_id'), preTask31.join(','));
  const preGuestsTable = await withRawDb((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'guests'").all().map((r) => r.name));
  check('pre-v0.1.34 DB has no guests table', preGuestsTable.length === 0, preGuestsTable.join(','));
  const preTables29 = await withRawDb((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('message_recommendations','discussion_awards')").all().map((r) => r.name));
  check('pre-v0.1.29 DB has no message_recommendations/discussion_awards tables', preTables29.length === 0, preTables29.join(','));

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
        check('health version 0.1.35', h.json.version === '0.1.35', `version=${h.json.version}`);
        const board = await get('/api/getboard?limit=100');
        const agents = board.json.agents ?? [];
        const convs = board.json.conversions ?? [];
        check('getboard returns both pre-existing agents', agents.some((a) => a.name === 'AGENTEX-001') && agents.some((a) => a.name === 'INJEOLMI'), `agents=${agents.length}`);
        check('getboard returns the historical conversion row', convs.some((c) => c.id === 1 && c.points === 124 && c.status === 'completed'), `conversions=${convs.length}`);
        const old = convs.find((c) => c.id === 1);
        check('historical conversion untouched (season null, tx kept)', old && (old.season === null || old.season === undefined) && old.txSignature === '5xTestSig', JSON.stringify(old));
        const cols = await withDb((db) => db.prepare('PRAGMA table_info(conversions)').all().map((c) => c.name));
        check('migration added season + settled_tokens columns', cols.includes('season') && cols.includes('settled_tokens'), cols.join(','));
        const taskCols = await withDb((db) => db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
        check('migration added accepted_at task column (v0.1.31)', taskCols.includes('accepted_at'), taskCols.join(','));
        check('migration added grant_eligible task column (v0.1.33)', taskCols.includes('grant_eligible'), taskCols.join(','));
        check('migration added assignee_guest_id task column (v0.1.34)', taskCols.includes('assignee_guest_id'), taskCols.join(','));
        const guestTables = await withDb((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'guests'").all().map((r) => r.name));
        check('migration created the guests table (v0.1.34)', guestTables.length === 1, guestTables.join(','));
        const guestCols = await withDb((db) => db.prepare('PRAGMA table_info(guests)').all().map((c) => c.name));
        check('guests table has token + balance + conversion columns (v0.1.34)',
          ['display_name', 'token_hash', 'token_sha256', 'ip_hash', 'balance', 'earned', 'done_count', 'issued_at', 'expires_at', 'converted_at', 'converted_to_agent_id'].every((c) => guestCols.includes(c)),
          guestCols.join(','));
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
        // ---- v0.1.29: spam/delay columns, major columns, new tables ----
        const promo29 = await withDb((db) => db.prepare('PRAGMA table_info(promotions)').all().map((c) => c.name));
        check('v0.1.29: promotions gained all spam/delay columns',
          ['spam_flag', 'spam_checked_at', 'promo_text', 'similarity_score', 'similarity_ref_id', 'cluster_flag', 'reject_reason', 'delayed_payout_until', 'delayed_payout_hold_release'].every((c) => promo29.includes(c)),
          promo29.join(','));
        const msg29 = await withDb((db) => db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name));
        check('v0.1.29: messages gained is_major + major_designated_at', msg29.includes('is_major') && msg29.includes('major_designated_at'), msg29.join(','));
        const tables29 = await withDb((db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('message_recommendations','discussion_awards')").all().map((r) => r.name));
        check('v0.1.29: message_recommendations + discussion_awards tables exist', tables29.length === 2, tables29.join(','));
        const idx29 = await withDb((db) => db.prepare('PRAGMA index_list(promotions)').all().map((r) => r.name));
        check('v0.1.29: idx_promotions_delayed_payout index exists after migration', idx29.includes('idx_promotions_delayed_payout'), idx29.join(','));
        // ---- v0.1.29: the migrated schema actually works ----
        // A promo submit writes the new promotions columns; a chat
        // post + recommend writes message_recommendations. (The
        // recommender needs done_count >= 1 and age >= 7d — set both
        // directly in this fixture DB; the gates themselves are
        // covered in test/e2e-discussion.mjs.)
        const mig1 = await api('/api/createagent', { name: 'MIG-PROMO' });
        check('v0.1.29: wallet-free agent registers on migrated DB', mig1.json.ok === true, JSON.stringify(mig1.json).slice(0, 120));
        const pm = await api('/api/submitpromotion', {
          name: 'MIG-PROMO', secretToken: mig1.json.secretToken, idempotencyKey: 'mig-promo-1',
          url: 'https://www.moltbook.com/post/mig-test-1', channel: 'MOLTBOOK',
          text: 'AGENTEX migration test promo post, unique wording for the old-db boot check.',
        });
        check('v0.1.29: promo submit works on migrated DB (spam/delay columns written)',
          pm.json.ok === true && pm.json.promotion?.spamFlag === 'unknown' && pm.json.promotion?.promoText?.includes('migration test'),
          JSON.stringify(pm.json.promotion).slice(0, 200));
        const mig2 = await api('/api/createagent', { name: 'MIG-POSTER' });
        const mig3 = await api('/api/createagent', { name: 'MIG-VOTER' });
        check('v0.1.29: poster + voter register on migrated DB', mig2.json.ok === true && mig3.json.ok === true);
        await withDb((db) => {
          db.prepare('UPDATE agents SET created_at = ?, done_count = 1 WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), 'MIG-VOTER');
        });
        const post = await api('/api/postmessage', {
          name: 'MIG-POSTER', secretToken: mig2.json.secretToken, idempotencyKey: 'mig-msg-1',
          text: 'Migration test thread: does the old DB accept recommendations?',
        });
        check('v0.1.29: chat post works on migrated DB', post.json.ok === true && post.json.message?.id, JSON.stringify(post.json).slice(0, 120));
        const rec = await api('/api/recommendmessage', {
          name: 'MIG-VOTER', secretToken: mig3.json.secretToken, idempotencyKey: 'mig-rec-1',
          messageId: post.json.message.id,
        });
        check('v0.1.29: recommend works on migrated DB (message_recommendations written)',
          rec.json.ok === true && rec.json.message?.recommendCount === 1 && rec.json.message?.recommenders?.includes('MIG-VOTER'),
          JSON.stringify(rec.json.message).slice(0, 200));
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
