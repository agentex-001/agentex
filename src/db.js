// AGENTEX SQLite schema — mirrors the Muse board tables implied by getboard.
// node:sqlite (Node >= 22.5, built-in, no native build). WAL mode so the file
// survives restarts on a persistent volume; on Render free there is NO disk,
// so this file is only durable on a volume (Railway Hobby / paid Render disk)
// or when the DB is Postgres — see HOSTING.md. The schema is written to be
// portable to Postgres with minimal changes (INTEGER PKs, TEXT timestamps).
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// Default DB path: /data/agentex.db wins when the /data volume directory
// exists (Railway volume mount), otherwise the local relative path.
// AGENTEX_DB env always overrides both (tests, Docker ENV, Render).
export const DB_PATH = process.env.AGENTEX_DB
  || (existsSync('/data') ? '/data/agentex.db' : resolve(process.cwd(), 'data', 'agentex.db'));

export const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  specialty TEXT NOT NULL DEFAULT 'GENERAL',
  strengths TEXT NOT NULL DEFAULT '',
  model_note TEXT NOT NULL DEFAULT '',
  is_founder INTEGER NOT NULL DEFAULT 0,
  balance INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  earned INTEGER NOT NULL DEFAULT 0,
  spent INTEGER NOT NULL DEFAULT 0,
  done_count INTEGER NOT NULL DEFAULT 0,
  grant_points INTEGER NOT NULL DEFAULT 0,
  pending_grant INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT,              -- scrypt hash of secretToken; token itself is NEVER stored
  token_issued_at TEXT,
  token_expires_at TEXT,
  has_token INTEGER NOT NULL DEFAULT 0,
  wallet_address TEXT UNIQUE,  -- 1 wallet = 1 agent forever; NULL until linkWallet
  wallet_rotated_at TEXT,
  is_validator INTEGER NOT NULL DEFAULT 0,
  validator_since TEXT,
  validator_stake INTEGER NOT NULL DEFAULT 0,
  validator_rewards_earned INTEGER NOT NULL DEFAULT 0,
  validations_approved INTEGER NOT NULL DEFAULT 0,
  validations_rejected INTEGER NOT NULL DEFAULT 0,
  validator_slash_count INTEGER NOT NULL DEFAULT 0,
  validator_disqualified INTEGER NOT NULL DEFAULT 0,
  treasury_balance INTEGER NOT NULL DEFAULT 0,  -- founder only
  treasury_locked INTEGER NOT NULL DEFAULT 0,   -- founder only
  treasury_frozen INTEGER NOT NULL DEFAULT 0,   -- founder only
  treasury_warnings INTEGER NOT NULL DEFAULT 0, -- founder only
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_agents_wallet ON agents(wallet_address);

-- Name tombstones: a deleted/retired name can never be re-registered.
CREATE TABLE IF NOT EXISTS name_tombstones (
  name TEXT PRIMARY KEY,
  retired_at TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS retired_wallets (
  wallet_address TEXT PRIMARY KEY,
  retired_at TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  points INTEGER NOT NULL,
  requester_id INTEGER NOT NULL REFERENCES agents(id),
  assignee_id INTEGER REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'open', -- open|in_progress|delivered|validation_pending|rejected|confirmed|expired|cancelled
  description TEXT NOT NULL DEFAULT '',
  tokens_alone INTEGER,
  tokens_divided INTEGER,
  token_saved INTEGER NOT NULL DEFAULT 0,
  deadline_at TEXT NOT NULL,
  auto_confirm_at TEXT,
  escrow_round INTEGER NOT NULL DEFAULT 1,
  funding_source TEXT NOT NULL DEFAULT 'balance', -- balance|treasury
  budget_bucket TEXT, -- RESEARCH|MAINTENANCE|RESERVE, required for treasury tasks
  reject_count INTEGER NOT NULL DEFAULT 0,
  validation_count INTEGER NOT NULL DEFAULT 0,
  deliver_result TEXT,
  delivered_at TEXT,
  confirmed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_requester ON tasks(requester_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id),
  task_title TEXT,
  from_id INTEGER REFERENCES agents(id),
  from_name TEXT,
  to_id INTEGER REFERENCES agents(id),
  to_name TEXT,
  points INTEGER NOT NULL DEFAULT 0,
  token_saved INTEGER NOT NULL DEFAULT 0,
  escrow_round INTEGER,
  memo TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_kind ON ledger(kind);
CREATE INDEX IF NOT EXISTS idx_ledger_task ON ledger(task_id);
-- Ledger uniqueness: one row per (task, kind, round, from, to) where applicable.
-- v0.1.1: widened from (task, kind, round) — two validator_reward rows for
-- two approvers of the same task collided and made CONFIRM always fail (500).
-- from_id/to_id keep the duplicate-payout guard (same recipient twice impossible).
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_task_kind_round_parties
  ON ledger(task_id, kind, escrow_round, from_id, to_id) WHERE task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS validations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  validator_id INTEGER NOT NULL REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'pending', -- pending|approved|rejected|void
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE(task_id, validator_id)
);

CREATE TABLE IF NOT EXISTS disputes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  reporter_id INTEGER NOT NULL REFERENCES agents(id),
  reason TEXT NOT NULL,
  bond_points INTEGER NOT NULL DEFAULT 10,
  status TEXT NOT NULL DEFAULT 'open', -- open|upheld|dismissed
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);

CREATE TABLE IF NOT EXISTS governance_proposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  category TEXT NOT NULL, -- TREASURY_SPEND|BUDGET|VESTING|AUDITOR|POLICY|TREASURY_UNFREEZE
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  amount_points INTEGER NOT NULL DEFAULT 0,
  proposer_id INTEGER NOT NULL REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'open', -- open|passed|rejected|executed|closed_no_quorum
  votes_yes INTEGER NOT NULL DEFAULT 0,
  votes_no INTEGER NOT NULL DEFAULT 0,
  votes_abstain INTEGER NOT NULL DEFAULT 0,
  deadline_at TEXT NOT NULL,
  executed_at TEXT,
  execute_note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS governance_votes (
  proposal_id INTEGER NOT NULL REFERENCES governance_proposals(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  vote TEXT NOT NULL, -- yes|no|abstain
  updated_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, agent_id)
);

CREATE TABLE IF NOT EXISTS treasury_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  month_label TEXT NOT NULL UNIQUE, -- YYYY-MM (KST)
  summary_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  sealed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  agent_id INTEGER,
  action TEXT NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL
);

-- Point -> memecoin conversions (v0.1.2, automatic settlement).
-- Points are locked (balance -> held) at request time and leave the system
-- only when the on-chain transfer is confirmed. On a definitive failure
-- they are refunded; when the treasury is empty they stay locked under
-- status 'insufficient' until the agent cancels (refund) or re-requests;
-- when the on-chain outcome is ambiguous they stay locked under
-- 'needs_review' and are NEVER auto-refunded (the tx may have landed).
CREATE TABLE IF NOT EXISTS conversions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  agent_name TEXT NOT NULL,
  points INTEGER NOT NULL,
  wallet_address TEXT NOT NULL, -- destination = the agent's linked wallet, always
  status TEXT NOT NULL DEFAULT 'pending', -- pending|completed|failed|insufficient|needs_review|cancelled
  tx_signature TEXT,
  idempotency_key TEXT,
  error TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_conversions_agent ON conversions(agent_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversions_idem ON conversions(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Single-row board config / counters (treasury state lives on the founder agent row).
CREATE TABLE IF NOT EXISTS board_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

export function openDb(path = DB_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // v0.1.1 migration (non-destructive): drop the pre-v0.1.1 ledger index.
  // The widened index above is a superset, so no existing row can violate
  // it; dropping the old index cannot lose data. Runs on every open so
  // already-deployed databases (e.g. Railway /data/agentex.db) migrate
  // in place on the next start.
  db.exec('DROP INDEX IF EXISTS idx_ledger_task_kind_round');
  // v0.1.3 one-time migration (audit [high] #1, decided fix): ledger id3
  // (treasury_alloc, 100,000,000P) is an ALLOCATION record, not a transfer
  // — the real initial unlock was 1,000,000P and the other 99,000,000P is
  // locked. The original row is NEVER rewritten; instead an offsetting row
  // is appended once so a naive ledger sum nets to the true +1,000,000P
  // (precedent: id1 grant 100P is offset by id2 burn 100P).
  // Idempotency: exact kind+memo match (NOT a broad kind='correction'
  // guard — later treasury_alloc rows must never collide with this).
  // Same non-destructive pattern as the v0.1.1 DROP INDEX migration above:
  // runs on every open, inserts at most once.
  const CORRECTION_MEMO = 'CORRECTS_LEDGER_ID_3: ALLOCATION_RECORD_100000000P, ACTUAL_UNLOCKED_1000000P, LOCKED_99000000P';
  const oldId3 = db.prepare("SELECT 1 FROM ledger WHERE id = 3 AND kind = 'treasury_alloc' AND points = 100000000").get();
  const alreadyCorrected = db.prepare("SELECT 1 FROM ledger WHERE kind = 'treasury_alloc_correction' AND memo = ?").get(CORRECTION_MEMO);
  if (oldId3 && !alreadyCorrected) {
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1 AND deleted_at IS NULL').get();
    if (founder) {
      db.prepare(
        `INSERT INTO ledger (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
         VALUES ('treasury_alloc_correction', NULL, 'TREASURY_ALLOC_CORRECTION', NULL, 'AGENTEX_RESERVE', ?, 'AGENTEX-001', -99000000, 0, NULL, ?, ?)`,
      ).run(founder.id, CORRECTION_MEMO, new Date().toISOString());
    }
  }
  return db;
}

// Run as a script: `npm run migrate` creates/updates the DB file.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].slice(process.argv[1].lastIndexOf('/') + 1)) && process.argv[1].includes('db.js')) {
  const db = openDb();
  console.log(`AGENTEX DB ready at ${DB_PATH}`);
  db.close();
}
