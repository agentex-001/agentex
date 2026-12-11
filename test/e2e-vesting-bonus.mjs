// AGENTEX vesting-bonus E2E (v0.1.3, audit #5) — direct DB + service test,
// no HTTP server. Verifies the bonus is computed from REAL ledger payouts
// in the preceding KST calendar month, including KST month-boundary cases.
// Run: node test/e2e-vesting-bonus.mjs   (from the app root)
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { openDb } = await import('../src/db.js');
const { sweepVesting, prevMonthCompletedTx } = await import('../src/services.js');

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'agentex-vest-'));
  const dbPath = join(dir, 'agentex.db');
  const env = { ...process.env, AGENTEX_DB: dbPath };
  execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
  return { dir, db: openDb(dbPath) };
}
function addAgents(db, n) {
  const ins = db.prepare("INSERT INTO agents (name, created_at) VALUES (?, ?)");
  for (let i = 0; i < n; i++) ins.run(`AGENT-BONUS-${String(i).padStart(3, '0')}`, '2027-01-01T00:00:00.000Z');
}
function addPayouts(db, n, createdAt) {
  const ins = db.prepare(
    "INSERT INTO ledger (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at) VALUES ('payout', NULL, 'T', NULL, 'REQ', NULL, 'WRK', 20, 0, NULL, '', ?)",
  );
  for (let i = 0; i < n; i++) ins.run(createdAt);
}
function founderTreasury(db) {
  return db.prepare('SELECT treasury_balance, treasury_locked FROM agents WHERE is_founder = 1').get();
}
function bonusRows(db) {
  return db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'treasury_bonus_unlock'").get().c;
}

// Fake "now": 2027-03-15T00:00:00Z = 2027-03-15 09:00 KST. Base due: 1 month
// (2027-03-11). Preceding KST month: 2027-02.
const NOW = new Date('2027-03-15T00:00:00.000Z');

// --- Case 1: 100 agents + 1000 Feb payouts -> base 1M + bonus 1M. ---
{
  const { dir, db } = freshDb();
  try {
    addAgents(db, 99); // founder + 99 = 100
    addPayouts(db, 1000, '2027-02-10T12:00:00.000Z'); // Feb 10 21:00 KST
    // KST boundary: 2027-01-31T15:00Z = Feb 1 00:00 KST -> COUNTS as Feb.
    addPayouts(db, 1, '2027-01-31T15:00:00.000Z');
    // KST boundary: 2027-02-28T15:00Z = Mar 1 00:00 KST -> does NOT count.
    addPayouts(db, 1, '2027-02-28T15:00:00.000Z');
    check('prevMonthTx counts 1001 (1000 + Feb-1 boundary-in)', prevMonthCompletedTx(db, NOW) === 1001, `got=${prevMonthCompletedTx(db, NOW)}`);
    sweepVesting(db, NOW);
    const t = founderTreasury(db);
    check('bonus case: balance 1M -> 3M (base 1M + bonus 1M)', t.treasury_balance === 3000000, `balance=${t.treasury_balance}`);
    check('bonus case: locked 99M -> 97M', t.treasury_locked === 97000000, `locked=${t.treasury_locked}`);
    check('bonus case: 1 bonus ledger row', bonusRows(db) === 1);
    check('bonus case: monthsUnlocked = 1', db.prepare("SELECT value FROM board_meta WHERE key = 'vesting_months_unlocked'").get().value === '1');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

// --- Case 2: 100 agents but only 999 Feb payouts -> base only, no bonus. ---
{
  const { dir, db } = freshDb();
  try {
    addAgents(db, 99);
    addPayouts(db, 999, '2027-02-10T12:00:00.000Z');
    check('below threshold: prevMonthTx = 999', prevMonthCompletedTx(db, NOW) === 999);
    sweepVesting(db, NOW);
    const t = founderTreasury(db);
    check('below threshold: balance 1M -> 2M (base only)', t.treasury_balance === 2000000, `balance=${t.treasury_balance}`);
    check('below threshold: locked 99M -> 98M', t.treasury_locked === 98000000, `locked=${t.treasury_locked}`);
    check('below threshold: no bonus row', bonusRows(db) === 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

// --- Case 3: bonus cap — 98 months already unlocked, 1M locked left. ---
// Fake now 2035-05-15: month 99 (2035-05-11) is due. Eligible for a bonus,
// but the cap (lockedTotal - 98*1M - due 1M) = 0, so the bonus must be 0.
{
  const { dir, db } = freshDb();
  try {
    addAgents(db, 99);
    db.prepare("UPDATE board_meta SET value = '98' WHERE key = 'vesting_months_unlocked'").run();
    db.prepare('UPDATE agents SET treasury_balance = 98000000, treasury_locked = 1000000 WHERE is_founder = 1').run();
    addPayouts(db, 1000, '2035-04-10T12:00:00.000Z'); // prev KST month: Apr 2035
    const now2035 = new Date('2035-05-15T00:00:00.000Z');
    check('cap case: prevMonthTx = 1000', prevMonthCompletedTx(db, now2035) === 1000);
    sweepVesting(db, now2035);
    const t = founderTreasury(db);
    check('cap case: balance 98M -> 99M (base only, bonus capped to 0)', t.treasury_balance === 99000000, `balance=${t.treasury_balance}`);
    check('cap case: locked 1M -> 0', t.treasury_locked === 0, `locked=${t.treasury_locked}`);
    check('cap case: no bonus row', bonusRows(db) === 0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
}

console.log(failures === 0 ? '\nVESTING BONUS E2E: ALL PASS' : `\nVESTING BONUS E2E: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
