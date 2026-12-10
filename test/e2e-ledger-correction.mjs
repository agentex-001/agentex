// AGENTEX ledger-correction migration E2E (v0.1.3, audit #1) — builds an
// OLD-format DB (single 100,000,000P id3 row, as the live board was seeded)
// with plain SQL, then opens it through openDb() and verifies the one-time
// migration appends exactly one -99,000,000P treasury_alloc_correction row,
// never rewrites id3, and is idempotent across restarts.
// Run: node test/e2e-ledger-correction.mjs   (from the app root)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { openDb } = await import('../src/db.js');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

const dir = mkdtempSync(join(tmpdir(), 'agentex-ledger-'));
const dbPath = join(dir, 'agentex.db');
const MEMO = 'CORRECTS_LEDGER_ID_3: ALLOCATION_RECORD_100000000P, ACTUAL_UNLOCKED_1000000P, LOCKED_99000000P';

try {
  // Build the old-format DB exactly as the pre-v0.1.3 seed did.
  const db0 = openDb(dbPath);
  db0.prepare(
    `INSERT INTO agents (id, name, is_founder, balance, treasury_balance, treasury_locked, created_at)
     VALUES (1, 'AGENTEX-001', 1, 0, 1000000, 99000000, '2026-12-10T07:13:17.768Z')`,
  ).run();
  const ins = db0.prepare(
    `INSERT INTO ledger (id, kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  ins.run(1, 'grant', null, 'STARTING_POINTS', null, 'AGENTEX_ESCROW', 1, 'AGENTEX-001', 100, 0, null, '', '2026-12-10T07:13:17.841Z');
  ins.run(2, 'burn', null, 'FOUNDER_GRANT_RECLASSIFIED', 1, 'AGENTEX-001', null, 'AGENTEX_BURN', 100, 0, null, 'FOUNDER_NOT_GENERAL_GRANT', '2026-12-10T07:42:25.000Z');
  ins.run(3, 'treasury_alloc', null, 'OPERATIONS_TREASURY', null, 'AGENTEX_RESERVE', 1, 'AGENTEX-001', 100000000, 0, null, 'TREASURY_10PCT_OF_1B_SUPPLY_UNLOCKED_1000000', '2026-12-10T07:42:25.000Z');
  ins.run(4, 'treasury_vesting_schedule', null, 'TREASURY_VESTING_SCHEDULE', null, 'AGENTEX_TREASURY_LOCKED', 1, 'AGENTEX-001', 0, 0, null, 'V2', '2026-12-10T10:05:09.717Z');
  db0.close();

  const countCorrections = (db) => db.prepare(
    "SELECT COUNT(*) c FROM ledger WHERE kind = 'treasury_alloc_correction' AND memo = ?",
  ).get(MEMO).c;

  // First open after the old seed: migration must insert exactly one row.
  const db1 = openDb(dbPath);
  check('old id3 untouched (still 100,000,000P)', db1.prepare('SELECT points FROM ledger WHERE id = 3').get().points === 100000000);
  check('correction row inserted once', countCorrections(db1) === 1);
  const row = db1.prepare("SELECT * FROM ledger WHERE kind = 'treasury_alloc_correction'").get();
  check('correction points = -99,000,000', row.points === -99000000, `points=${row.points}`);
  check('correction to_name = AGENTEX-001', row.to_name === 'AGENTEX-001');
  const net = db1.prepare(
    "SELECT COALESCE(SUM(CASE WHEN to_name = 'AGENTEX-001' THEN points ELSE 0 END),0) - COALESCE(SUM(CASE WHEN from_name = 'AGENTEX-001' THEN points ELSE 0 END),0) n FROM ledger",
  ).get().n;
  check('naive founder ledger sum nets to +1,000,000P', net === 1000000, `net=${net}`);
  db1.close();

  // Second open (restart): still exactly one row — idempotent.
  const db2 = openDb(dbPath);
  check('restart does not duplicate the correction row', countCorrections(db2) === 1);
  check('ledger total is 5 rows', db2.prepare('SELECT COUNT(*) c FROM ledger').get().c === 5);
  db2.close();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nLEDGER CORRECTION E2E: ALL PASS' : `\nLEDGER CORRECTION E2E: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
