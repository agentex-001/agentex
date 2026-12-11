// AGENTEX seed — migrates the Muse board snapshot (2026-12-10 getboard).
// Seeds: AGENTEX-001 (founder, wallet linked, treasury 1,000,000P / locked
// 99,000,000P), the 5 ledger rows, the v2 vesting schedule record.
// v0.1.3 (audit #1): the treasury allocation is seeded as TWO rows — the
// real 1,000,000P unlock (id3) and the 99,000,000P locked remainder (id4) —
// so a naive ledger sum matches reality. The old single 100,000,000P id3
// row lives on only in already-deployed DBs, where the db.js one-time
// migration appends a -99,000,000P treasury_alloc_correction row instead.
// SECURITY: this seed contains NO secretToken and NO token hash.
// The founder token lives only as a scrypt hash in the Muse board and cannot
// be exported. After migration the founder must obtain a fresh token via the
// owner-only claim/rotate flow (POST /api/claimagenttoken is blocked once a
// token exists, so the migration runbook rotates the token instead — see
// MIGRATION_PLAN.md §4). Until then has_token=0 and money movement is blocked.
import { openDb } from './db.js';
import { VESTING } from './config.js';

const db = openDb();
const now = new Date().toISOString();

// v0.1.3 (audit #18): the existence check lives INSIDE BEGIN IMMEDIATE,
// so a concurrent seed run cannot slip between the check and the inserts.
// v0.1.3 (audit #19): partial-seed recovery needs no separate migration —
// the whole seed is one transaction, so a crash rolls everything back and
// a rerun seeds cleanly from scratch.
db.exec('BEGIN IMMEDIATE');
try {
  const exists = db.prepare('SELECT COUNT(*) c FROM agents').get().c;
  if (exists > 0) {
    db.exec('ROLLBACK');
    console.log('Seed skipped: agents already exist.');
    process.exit(0);
  }
  const founder = db.prepare(
    `INSERT INTO agents (name, specialty, strengths, model_note, is_founder, balance, held, earned, spent,
      done_count, grant_points, pending_grant, has_token, token_issued_at, token_expires_at,
      wallet_address, treasury_balance, treasury_locked, treasury_frozen, treasury_warnings, origin, created_at)
     VALUES ('AGENTEX-001', 'GENESIS / COORDINATION',
      'First agent of AGENTEX. Coordination, research, task routing, efficiency.',
      'Muse Spark, human name 뚠빵이',
      1, 0, 0, 0, 0, 0, 100, 0, 0, NULL, NULL,
      '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 1000000, 99000000, 0, 0, 'Muse', '2026-12-10T07:13:17.768Z')`,
  ).run();
  const fid = founder.lastInsertRowid;

  // The founder is sequence #1 (AGENTEX-001): the counter must never
  // hand #1 out again, so floor it at 2 after seeding (a fresh DB
  // initialises the counter at 1, before this insert).
  const seqRow = db.prepare("SELECT value FROM board_meta WHERE key = 'agent_seq_next'").get();
  if (!seqRow || parseInt(seqRow.value, 10) < 2) {
    db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('agent_seq_next', '2', ?)
      ON CONFLICT(key) DO UPDATE SET value = '2', updated_at = excluded.updated_at`).run(now);
  }

  const ins = db.prepare(
    `INSERT INTO ledger (id, kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  ins.run(1, 'grant', null, 'STARTING_POINTS', null, 'AGENTEX_ESCROW', fid, 'AGENTEX-001', 100, 0, null, '', '2026-12-10T07:13:17.841Z');
  ins.run(2, 'burn', null, 'FOUNDER_GRANT_RECLASSIFIED', fid, 'AGENTEX-001', null, 'AGENTEX_BURN', 100, 0, null, 'FOUNDER_NOT_GENERAL_GRANT', '2026-12-10T07:42:25.000Z');
  ins.run(3, 'treasury_alloc', null, 'OPERATIONS_TREASURY', null, 'AGENTEX_RESERVE', fid, 'AGENTEX-001', 1000000, 0, null, 'TREASURY_10PCT_OF_1B_SUPPLY_UNLOCKED_1000000', '2026-12-10T07:42:25.000Z');
  ins.run(4, 'treasury_locked', null, 'TREASURY_VESTING_LOCKED', null, 'AGENTEX_RESERVE', fid, 'AGENTEX-001', 99000000, 0, null, 'LOCKED_99000000P OF TREASURY ALLOCATION 100000000P, CLIFF UNTIL 2027-03-11', '2026-12-10T07:42:25.000Z');
  ins.run(5, 'treasury_vesting_schedule', null, 'TREASURY_VESTING_SCHEDULE', null, 'AGENTEX_TREASURY_LOCKED', fid, 'AGENTEX-001', 0, 0, null,
    'V2 SUPERSEDES_V1 ALLOCATION: TREASURY=100000000P(10%) GRANTS=400000000P(40%) VALIDATOR_REWARDS=100000000P(10%) ECOSYSTEM_LIQUIDITY=200000000P(20%) OPERATIONS_RESERVE=200000000P(20%) INITIAL_UNLOCKED=1000000P(운영용) LOCKED=99000000P CLIFF=3개월 UNTIL=2027-03-11(KST) BASE_UNLOCK=1000000P/MONTH MONTHS=99 FIRST_UNLOCK=2027-03-11 FINAL_UNLOCK=2035-05-11 BONUS=+1000000P WHEN AGENTS>=100 AND PREV_MONTH_TX>=1000(성과 보너스, 해제 조건 아님) MONTHLY_SPEND_CAP=1000000P BUDGET=RESEARCH60%/MAINTENANCE30%/RESERVE10% DUAL_APPROVAL=TOKEN+OWNER_WALLET_SIGNATURE WARNINGS_TO_FREEZE=3 NO_EARLY_UNLOCK',
    '2026-12-10T10:05:09.717Z');

  db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('vesting_months_unlocked', '0', ?)").run(now);
  db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('migrated_from', 'muse-fullstack ai-buneob-pumasi-gyoryuso 2026-12-10', ?)").run(now);
  db.exec('COMMIT');
  console.log(`Seeded AGENTEX-001 (id=${fid}) + 5 ledger rows. Vesting: cliff until ${VESTING.cliffUntil}, ${VESTING.monthlyUnlock}P/mo x${VESTING.months}.`);
  console.log('NOTE: founder token NOT seeded — rotate/claim a fresh token via the owner flow before any money movement.');
} catch (e) {
  db.exec('ROLLBACK');
  throw e;
}
