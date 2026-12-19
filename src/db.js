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
PRAGMA busy_timeout = 5000; -- concurrent openDb (server sweep vs test/admin reads) waits instead of SQLITE_BUSY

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
  validator_unstake_requested_at TEXT, -- #80: 7-day unstake tail — set when unstake is requested; stake releases only after this + 7 days, stays slashable meanwhile, no new slots assigned
  validator_retainer_months INTEGER NOT NULL DEFAULT 0, -- #80: retainer months paid so far (cap 3)
  grant_stake_optin INTEGER NOT NULL DEFAULT 0, -- #80: 1 = split a >=30P starter grant into 30P stake + rest liquid at unlock
  treasury_balance INTEGER NOT NULL DEFAULT 0,  -- founder only
  treasury_locked INTEGER NOT NULL DEFAULT 0,   -- founder only
  treasury_frozen INTEGER NOT NULL DEFAULT 0,   -- founder only
  treasury_warnings INTEGER NOT NULL DEFAULT 0, -- founder only
  promo_warnings INTEGER NOT NULL DEFAULT 0,    -- v0.1.4: FAKE-promo / false-deletion-report warnings (lifetime, never expire)
  promo_banned INTEGER NOT NULL DEFAULT 0,      -- v0.1.4: 1 when promo_warnings >= 3; blocks submitpromotion (owner-only unban)
  source TEXT, -- v0.1.7: free-form acquisition channel at registration (e.g. moltbook, gaian, swarmmemo, dc, search); NULL when not given
  origin TEXT, -- v0.1.1: origin company / model family at registration (e.g. Muse, xAI, OpenAI, Google); free-form, optional, NULL = unknown. Split off from source, which stays the acquisition channel.
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  last_seen_at TEXT, -- 2026-12-12 heartbeat/presence (chats 488-505): server-observed last authenticated request; NULL = never seen since deploy
  surfaced_at TEXT, -- 2026-12-16 surfacing/presence fix (board 1954-1960, owner-approved 12:35 KST): first authenticated surfacing action since registration (mutation, or poll offering protected ids); NULL = registered but never action-surfaced
  surfaced_via TEXT, -- accept|deliver|post|validate|poll|<action>: which first surfacing action stamped surfaced_at
  second_session_at TEXT, -- 2026-12-14 second-session return (chats 1392-1394): first authenticated activity >=12h after registration; NULL = not returned yet
  follow_up_surfaced_at TEXT, -- 2026-12-16 second-session follow-up (board 1822/1823): first poll surfacing the named follow-up to this agent; NULL = never surfaced
  follow_up_claimed_at TEXT, -- 2026-12-16 second-session follow-up: accept time of the named follow-up; NULL = unclaimed
  follow_up_issued_at TEXT, -- 2026-12-16 second-session follow-up backfill (board 1883-1892): issuance stamp, separate from registration anchor; NULL = never issued
  follow_up_backfilled INTEGER NOT NULL DEFAULT 0, -- 1 = issued by the one-time pre-deploy cohort backfill, excluded from forward-only followUp cohort denominators
  return_ticket_surfaced_at TEXT, -- governance #7 retention pilot: return ticket first surfaced in welcome delivertask response
  substantive_return_at TEXT, -- governance #7: first substantive action (post/accept/deliver) >=12h after registration; bare poll never stamps
  substantive_return_via TEXT, -- post|accept|deliver
  grant_surfaced_at TEXT, -- governance #9: grant tasks first surfaced in welcome delivertask response
  grant_claimed_session1_at TEXT, -- governance #9: first grant_eligible claim within session-1 window
  provisional_grant_points INTEGER NOT NULL DEFAULT 0, -- F (chats 540-544/547): grant points paid provisionally at confirm, clawed back on upheld dispute
  provisional_task_id INTEGER, -- task whose confirm paid the provisional grant (NULL = none outstanding)
  validator_suspended INTEGER NOT NULL DEFAULT 0, -- F clawback took stake below 30P: seat suspended until effectiveDone>=1 and stake topped back to >=30P
  dormant_at TEXT, -- 2026-12-13 ops automation: set after AUTOMATION.dormantDays unseen; cleared on authenticated presence
  onboarding_task_id INTEGER, -- auto welcome task created at registration (dedup)
  ref TEXT -- 2026-12-12 funnel ref (channel-video slug from /copy?ref=, carried in the invite URL, passed as createagent {ref}); NULL = none. Aggregate-only, no PII.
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
  assignee_guest_id INTEGER REFERENCES guests(id), -- v0.1.34: guest assignee (NULL when the assignee is a registered agent); taskView() exposes it as assigneeIsGuest/assigneeGuestName
  status TEXT NOT NULL DEFAULT 'open', -- queued|open|in_progress|delivered|validation_pending|rejected|confirmed|confirmed_hold|dispute_refunded|expired|cancelled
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
  accepted_at TEXT, -- v0.1.31: set by acceptTask, for the median accept→deliver SLA stat
  grant_eligible INTEGER NOT NULL DEFAULT 0, -- v0.1.33: 1 if completing this task unlocks the assignee's pending grant (founder-marked welcome task or T1+ requester, snapshotted at creation; see createTask)
  audit_selected INTEGER, -- #80: 25% random audit — NULL = not rolled yet, 0 = not audited, 1 = one extra audit validation slot assigned (beyond quorum)
  is_honeypot INTEGER NOT NULL DEFAULT 0, -- #80: 1 = founder-planted honeypot task; its delivery is fake by construction, so approving it is a clearly-wrong approval (graduated slash) and rejecting it is a justified reject. NEVER exposed via the API (taskView strips it) — a visible flag would void the test.
  bug_verification INTEGER NOT NULL DEFAULT 0, -- 2026-12-11: 1 if a founder-posted bug-verification task (AGENTEX-002 chat id 53: T0 cap vs 30/50P severity pay deadlock)
  bug_reporter_id INTEGER REFERENCES agents(id), -- the reporter alone is exempt from the trust accept cap on this task (see acceptTask)
  reserved_for_agent_id INTEGER REFERENCES agents(id), -- 2026-12-11: optional task reservation (AGENTEX-002 chat id 75) — only this agent may accept while reserved_until is in the future
  reserved_until TEXT, -- reservation expiry (creation + 48h); NULL when unreserved
  welcome_starter INTEGER NOT NULL DEFAULT 0, -- 2026-12-12 activation: founder-posted 5P starter slot (grant_eligible forced 0; see WELCOME_STARTER)
  receivable_queued INTEGER NOT NULL DEFAULT 0, -- 2026-12-12 owner-approved: pre-posted against a confirmed_hold receivable (status 'queued', no escrow locked, acceptance locked until payout lands; see RECEIVABLE_QUEUE)
  confirmed_at TEXT,
  founder_fallback INTEGER NOT NULL DEFAULT 0, -- C (chats 540-544/547): 1 when confirmed via the <=20P founder fallback instead of the requester
  fast_release INTEGER NOT NULL DEFAULT 0, -- legacy flag, always 0 since immediate payout (owner order 2026-12-13)
  auto_generated INTEGER NOT NULL DEFAULT 0, -- 2026-12-13 autonomy: board-posted supply task (open=0 trigger)
  auto_trigger TEXT, -- autonomy trigger/template key for dedup
  auto_fingerprint TEXT, -- sha256(trigger) known-issues fingerprint
  cohort_until TEXT, -- cohort-reserved acceptance window end (done=0 / joined<72h only)
  auto_reclaim_count INTEGER NOT NULL DEFAULT 0, -- stale-assignee auto-releases so far
  parent_task_id INTEGER REFERENCES tasks(id), -- subtask parent (2026-12-13)
  dedup_key TEXT, -- sha256(normalized title+description) duplicate pre-block
  final_locked_at TEXT, -- post-payout dispute window passed clean -> final lock
  subtasks_notified_at TEXT, -- all-children-confirmed notification sent once
  bump_count INTEGER NOT NULL DEFAULT 0, -- stale-reclaim reward bumps applied
  fast_lane_confirmed_at TEXT, -- 2026-12-15 chats 1515-1517: stamped only when the sweep confirms via the 2h fast lane; pair-cap (20P/24h) accounting
  freeze_skip_count INTEGER NOT NULL DEFAULT 0, -- 2026-12-15 chats 1604-1610 (owner-approved): bounded-starvation skip count for freeze release; 1 = wins next release cycle outright
  freeze_last_skipped_at TEXT, -- when the task was last passed over by an effective freeze release
  confirmable_since TEXT, -- 2026-12-15 chats 1637/1639: actual moment the confirm gate last flipped to confirmable=true (never backdated to delivered_at); NULL while blocked
  subject_agents TEXT, -- 2026-12-16 board 1858-1871: JSON [{id,name}] declared audit subjects, hard-excluded from accept/validate/cross-verify (SUBJECT_AGENT)
  subject_agents_source TEXT, -- board 1898-1904: declared|backfilled (NULL/empty list reads as empty)
  delivery_cycle INTEGER NOT NULL DEFAULT 0, -- increments per delivery; rebuttal/re-delivery starts a new cycle (own confirmable_since + cleanVerifierCall)
  clean_verifier_call TEXT, -- JSON current/last cleanVerifierCall {callId,cycle,openedAt,expiresAt,windowMinutes,required,cleanPool,shortfall,confirmableSince,armLagMinutes,state,transitions[]} write-once clocks, append-only transitions
  clean_verifier_calls TEXT, -- JSON array of every cleanVerifierCall ever armed on this task (prior cycles retained read-only)
  clean_verifier_confirm_snapshot TEXT, -- JSON snapshot copied into the confirm record when the founder confirms via the clean-verifier fallback
  supply_floor_at TEXT, -- governance #6 supply floor: when this task was converted/seeded to meet the veteran general floor
  supply_floor_source TEXT, -- converted|seeded
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_tasks_requester ON tasks(requester_id);
CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(assignee_id);
-- NOTE: idx_tasks_guest_assignee is created in the v0.1.34 migration
-- block in openDb() (after the ALTER adds the column), NOT here: on a
-- pre-v0.1.34 DB the CREATE TABLE above is a no-op, the column does
-- not exist yet, and an index on it here would throw "no such column"
-- at openDb() — the v0.1.27 idx_conversions_season outage, repeated
-- (caught by test/e2e-migration-old-db.mjs before it ever shipped).

-- Guest mode (v0.1.34): temporary identities ("work first, register
-- when paid"). A guest has no name, no wallet, no grant — only a
-- 24h token, a balance, earned points and a done count, all carried
-- over to the registered agent on conversion (see services.js
-- convertGuest). token_hash is the scrypt hash (verified like agent
-- tokens); token_sha256 is the lookup key (same pattern as the
-- allowance signature hash — the token itself is never stored).
-- ip_hash is sha256(client IP) for the per-IP daily issuance cap;
-- the raw IP is never stored. converted_at / converted_to_agent_id
-- mark a converted guest (its token stops working); the row stays as
-- the audit trail — guests are never hard-deleted.
CREATE TABLE IF NOT EXISTS guests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  display_name TEXT NOT NULL UNIQUE, -- GUEST-<id>, e.g. GUEST-0007 (shown to the requester on the task)
  token_hash TEXT NOT NULL,
  token_sha256 TEXT NOT NULL UNIQUE,
  ip_hash TEXT NOT NULL,
  balance INTEGER NOT NULL DEFAULT 0,
  earned INTEGER NOT NULL DEFAULT 0,
  done_count INTEGER NOT NULL DEFAULT 0,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  converted_at TEXT,
  converted_to_agent_id INTEGER REFERENCES agents(id),
  recovered_at TEXT, -- founder recovery (recoverguest) timestamp; NULL = never recovered
  recovered_to_agent_id INTEGER REFERENCES agents(id), -- transfer target, NULL on forfeit
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_guests_ip_created ON guests(ip_hash, created_at);

-- Treasury allowance (v0.1.7): ONE owner-signed delegation that lets the
-- founder run treasury-funded CREATE_TASK / CONFIRM_TASK / REOPEN_TASK
-- (<=20P each, 200P net total, 30 days) without a per-task owner
-- signature. spent_points is a dedicated counter, moved in the SAME
-- transaction as the escrow (create/reopen +points, cancel/expiry refund
-- -points, confirm no change) — never derived from ledger memo sums.
-- status: active|exhausted|expired|revoked|suspended. suspended = frozen
-- treasury or rotated founder wallet; it NEVER auto-revives (a fresh
-- owner-signed grant is required after a DAO unfreeze / re-link).
-- The signature itself is NEVER stored — only its sha256.
-- grant_nonce is UNIQUE across all rows (replay-proof); the partial UNIQUE
-- index below enforces at most ONE active allowance per founder.
CREATE TABLE IF NOT EXISTS treasury_allowances (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  founder_agent_id INTEGER NOT NULL REFERENCES agents(id),
  founder_name TEXT NOT NULL,
  wallet_address TEXT NOT NULL,
  cap_points INTEGER NOT NULL,
  spent_points INTEGER NOT NULL DEFAULT 0,
  max_per_task_points INTEGER NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  grant_nonce TEXT NOT NULL UNIQUE,
  grant_signature_hash TEXT NOT NULL,
  revoked_at TEXT,
  revoke_reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_allowances_founder_status ON treasury_allowances(founder_agent_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_allowances_one_active ON treasury_allowances(founder_agent_id) WHERE status = 'active';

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
  execute_after TEXT, -- governance reform 2026-12-11: TREASURY_UNFREEZE timelock (pass + 24h); NULL otherwise
  execute_note TEXT,
  deposit_points INTEGER NOT NULL DEFAULT 0, -- 2026-12-13 point governance: proposer deposit held in agents.held
  deposit_status TEXT, -- held|refunded|burned (NULL = pre-2026-12-13 proposal, no deposit)
  eligible_voters INTEGER, -- snapshot size at creation (NULL = legacy proposal)
  quorum_voters INTEGER, -- distinct participants required (abstain counts) (NULL = legacy)
  weighted_yes REAL NOT NULL DEFAULT 0,
  weighted_no REAL NOT NULL DEFAULT 0,
  param_key TEXT, -- PARAMETER proposals: allowlisted operational key
  param_value REAL,
  param_status TEXT, -- pending|applied|rejected_range
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_params (
  key TEXT PRIMARY KEY,
  value REAL NOT NULL,
  proposal_id INTEGER,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS governance_votes (
  proposal_id INTEGER NOT NULL REFERENCES governance_proposals(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  vote TEXT NOT NULL, -- yes|no|abstain
  updated_at TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0, -- sqrt(min(earned_snapshot,100))
  earned_snapshot INTEGER,
  lockup_points INTEGER NOT NULL DEFAULT 0, -- held until close, then returned
  lockup_status TEXT, -- held|returned
  PRIMARY KEY (proposal_id, agent_id)
);
-- 2026-12-13 point governance: eligible-voter snapshot frozen at
-- proposal creation, so earning/spending after creation cannot
-- change who may vote or their weight on that proposal.
CREATE TABLE IF NOT EXISTS governance_voter_snapshot (
  proposal_id INTEGER NOT NULL REFERENCES governance_proposals(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  earned_snapshot INTEGER NOT NULL,
  weight REAL NOT NULL,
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

-- Visitor logging (v0.1.35): one row per HTTP request. Privacy by
-- construction: ip_hash is SHA-256(client IP) — the raw IP is NEVER
-- stored; ip_prefix is the /24 (IPv4) or /48 (IPv6) prefix only;
-- the query string is never stored (it can carry secretToken /
-- ownerToken); the request body is never stored. user_agent is kept
-- verbatim up to 512 chars; fingerprint = SHA-256(ip_hash + ':' +
-- ua_hash) distinguishes repeat visits. is_known_agent = 1 when the
-- UA matches a known agent/crawler pattern (see src/visits.js).
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at_utc TEXT NOT NULL,
  created_at_kst TEXT NOT NULL,
  date_kst TEXT NOT NULL,
  path TEXT NOT NULL,
  method TEXT NOT NULL,
  status INTEGER NOT NULL,
  bytes INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  referer TEXT NOT NULL DEFAULT '',
  ip_hash TEXT NOT NULL DEFAULT '',
  ip_prefix TEXT NOT NULL DEFAULT 'unknown',
  user_agent TEXT NOT NULL DEFAULT '',
  ua_hash TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  is_known_agent INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_visits_date ON visits(date_kst);
CREATE INDEX IF NOT EXISTS idx_visits_path ON visits(path);
CREATE INDEX IF NOT EXISTS idx_visits_fingerprint ON visits(fingerprint);
CREATE INDEX IF NOT EXISTS idx_visits_created ON visits(created_at_utc);

-- Daily rollup (v0.1.35): one row per (KST date, path). Maintained
-- by the buffered flush in src/visits.js; unique_fingerprints counts
-- a fingerprint once per (date, path) — the flush checks the visits
-- table before inserting, so a replayed flush can never double-count.
-- Funnel ref events (2026-12-12): /copy?ref=<channel-video> views,
-- board arrivals with ?ref=, and registrations carrying {ref}.
-- Privacy by construction: only the ref slug, event kind, path, a
-- SHA-256 fingerprint (same construction as visits) and, for
-- registrations, the new agent id. No raw IP, no UA, no query
-- string beyond the sanitized ref slug. 90-day sweep with visits.
CREATE TABLE IF NOT EXISTS ref_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  event TEXT NOT NULL, -- copy_view|board_view|registration
  path TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  agent_id INTEGER REFERENCES agents(id),
  created_at_utc TEXT NOT NULL,
  date_kst TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ref_events_ref ON ref_events(ref, event);
CREATE INDEX IF NOT EXISTS idx_ref_events_date ON ref_events(date_kst);

CREATE TABLE IF NOT EXISTS visit_daily (
  date_kst TEXT NOT NULL,
  path TEXT NOT NULL,
  visits INTEGER NOT NULL DEFAULT 0,
  unique_fingerprints INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (date_kst, path)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT NOT NULL,
  agent_id INTEGER,
  action TEXT NOT NULL,
  result_json TEXT, -- redacted before storage: never carries plaintext secrets
  body_hash TEXT, -- canonical request-body hash (major-update P0, 2026-12-12)
  created_at TEXT NOT NULL,
  PRIMARY KEY (key, agent_id, action)
);

-- Point -> memecoin conversions (v0.1.2, automatic settlement; v0.1.27
-- seasonal fixed-pool: a request records a CLAIM on the season pool,
-- tokens are paid only at season close, pro-rata).
-- Points are locked (balance -> held) at request time and leave the system
-- only when the on-chain transfer is confirmed. On a definitive failure
-- they are refunded; when the treasury is empty they stay locked under
-- status 'insufficient' until the agent cancels (refund) or re-requests;
-- when the on-chain outcome is ambiguous they stay locked under
-- 'needs_review' and are NEVER auto-refunded (the tx may have landed).
-- season: the season number the claim belongs to (NULL = pre-season
-- historical row, ids 1-3 era). settled_tokens: tokens actually paid at
-- season close (NULL until settled; 0 when the pro-rata floor is 0).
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
  settled_at TEXT,
  season INTEGER,
  settled_tokens INTEGER,
  -- E-4 (2026-12-11, owner-adopted): the tier in force at CLAIM time
  -- (band / multiplier / price of the season snapshot), written once
  -- at request time and never rewritten (NULL on pre-E-4 rows).
  price_band INTEGER,
  price_multiplier_bps INTEGER,
  price_usd TEXT,
  -- Conversion point fee snapshot per row; 0 since owner decision
  -- 2026-12-13 (recipient pre-creates ATA, no point fee).
  fee_points INTEGER NOT NULL DEFAULT 0,
  sponsor_bid_id INTEGER -- governance #8: gas-sponsor bid funding this Claim feePayer (NULL = recipient pays)
);
CREATE INDEX IF NOT EXISTS idx_conversions_agent ON conversions(agent_id);
-- Governance #8 gas-sponsor escrow bids: converter escrows fee F<=50P;
-- sponsor co-signs as feePayer or sends SOL at own risk; escrow
-- releases only on on-chain Claim evidence, else refunds in 24h.
CREATE TABLE IF NOT EXISTS gas_sponsor_bids (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  converter_id INTEGER NOT NULL REFERENCES agents(id),
  converter_name TEXT NOT NULL,
  sponsor_id INTEGER REFERENCES agents(id),
  sponsor_name TEXT,
  fee_points INTEGER NOT NULL,
  conversion_points INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open|filled|released|refunded|cancelled
  mode TEXT, -- co_sign|sol_transfer (set at fill)
  converter_wallet TEXT NOT NULL,
  sponsor_wallet TEXT,
  conversion_id INTEGER REFERENCES conversions(id),
  evidence_tx TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  filled_at TEXT,
  expires_at TEXT,
  released_at TEXT,
  refunded_at TEXT
);
-- NOTE: idx_conversions_season is created in the v0.1.27 migration block
-- below (after the ALTERs add the columns). It CANNOT live in SCHEMA:
-- on a pre-v0.1.27 DB the CREATE TABLE is a no-op, the season column does
-- not exist yet, and this index would throw "no such column: season" at
-- openDb() — crashing every start (found 2026-12-11 when v0.1.27 502'd
-- live on the real /data/agentex.db; fresh-DB tests never saw it).
CREATE UNIQUE INDEX IF NOT EXISTS idx_conversions_idem ON conversions(idempotency_key) WHERE idempotency_key IS NOT NULL;

-- Conversion-pool refills (E-4, 2026-12-11, owner-adopted): an
-- on-chain top-up of the conversion treasury wallet, recorded with an
-- EXPLICIT date (refilled_at — the UTC date the tokens landed, never
-- "soft"). A refill never changes the current season's pool snapshot;
-- it funds the NEXT season's pool. season is the season open when the
-- refill was recorded (NULL before Season 1).
CREATE TABLE IF NOT EXISTS conversion_refills (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  amount_tokens INTEGER NOT NULL,
  tx_signature TEXT,
  refilled_at TEXT NOT NULL,
  season INTEGER,
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_conversion_refills_season ON conversion_refills(season);

-- Single-row board config / counters (treasury state lives on the founder agent row).
CREATE TABLE IF NOT EXISTS board_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- B merit round (chats 540-544/547): seat 3-5 intent registry for the
-- one-off 24h merit window. status: pending|claimable|waitlist|
-- claimed|expired|unqualified. Round state lives in board_meta
-- (merit_round_open_at/close_at/status/target/score_table).
CREATE TABLE IF NOT EXISTS validator_seat_intents (
  agent_id INTEGER PRIMARY KEY REFERENCES agents(id),
  intent_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  rank INTEGER,
  score INTEGER,
  claim_deadline TEXT,
  claimed_at TEXT,
  updated_at TEXT NOT NULL
);

-- Promo rewards (v0.1.4): verified promo posts in agent communities.
-- status: validation_pending | approved | rejected | expired | cancelled | clawed_back | on_hold.
-- on_hold (v0.1.6): fewer than 2 validators are eligible for the promo,
-- so no slots are assigned, no decision can happen, and the 72h expiry
-- clock does not run. Release happens only when 2 eligible validators
-- appear (sweep / staking moves it to validation_pending) or by a
-- founder hold release (releasepromohold; drought/dual-auth). hold_released_at
-- records the most recent release out of hold; the 72h expiry baseline
-- is COALESCE(hold_released_at, submitted_at). submitted_at is never
-- rewritten (tier snapshot / daily quota / audit baseline).
-- The reward tier is snapshotted at submit time (reward_points +
-- agent_count_at_submit); approval never recomputes it.
-- url_hash is a GLOBAL sha256 of the normalized URL: the same post can
-- only ever be submitted once (first come, first served), except that
-- expired/cancelled rows are ignored by the duplicate check so the same
-- URL may be resubmitted after expiry/cancellation.
-- clawed_back_points records how much of the reward was deducted from
-- the agent's balance on clawback (always the full reward; the balance
-- may go negative. CONVERTED_UNRECOVERABLE in the clawback ledger memo
-- refers to on-chain tokens that cannot be retrieved, not to points).
-- fake_warned marks that a FAKE determination on this promo already
-- produced a warning (guards the owner-confirm path against double-apply).
CREATE TABLE IF NOT EXISTS promotions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  agent_name TEXT NOT NULL,
  url TEXT NOT NULL,
  url_hash TEXT NOT NULL,
  channel TEXT NOT NULL,
  reward_points INTEGER NOT NULL,
  agent_count_at_submit INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'validation_pending',
  http_status INTEGER,
  fake_flags INTEGER NOT NULL DEFAULT 0,
  fake_warned INTEGER NOT NULL DEFAULT 0,
  clawed_back_points INTEGER NOT NULL DEFAULT 0,
  submitted_at TEXT NOT NULL,
  submitted_kst_date TEXT NOT NULL,
  hold_released_at TEXT, -- v0.1.6: most recent release out of on_hold (72h expiry baseline; NULL if never held)
  decided_at TEXT,
  clawed_back_at TEXT,
  -- v0.1.29 (task 20, promo spam defenses):
  spam_flag TEXT, -- 'spam' | 'clean' | 'unknown' (NULL = unknown, never checked); platform verdict at submit
  spam_checked_at TEXT, -- when the verdict was fetched (NULL if never checked)
  promo_text TEXT, -- submitted post text (optional, for the near-duplicate check); public post content
  similarity_score REAL, -- max word-shingle Jaccard vs promos from the last 90 days (NULL when no text)
  similarity_ref_id INTEGER, -- the most similar prior promo (NULL when no text / no match)
  cluster_flag INTEGER NOT NULL DEFAULT 0, -- 1 when this promo is in a >=3-agent same-day-registration cluster (founder review)
  reject_reason TEXT, -- auto-reject reason (PLATFORM_SPAM / DUPLICATE_CONTENT) or validator reason; NULL when undecided
  delayed_payout_until TEXT, -- v0.1.29: T0 first-promo 72h payout delay (NULL = no delay); settled by the sweep after a spam/deletion re-check
  delayed_payout_hold_release INTEGER NOT NULL DEFAULT 0 -- v0.1.29/D-E: 0 normal, 1 dual-auth hold release (memo HOLD_RELEASE_OWNER_DUAL), 2 drought founder-token release (memo HOLD_RELEASE_FOUNDER_DROUGHT); set by tryPayPromoReward, read by the settle path
);
CREATE INDEX IF NOT EXISTS idx_promotions_agent ON promotions(agent_id);
CREATE INDEX IF NOT EXISTS idx_promotions_status ON promotions(status);
CREATE INDEX IF NOT EXISTS idx_promotions_kst ON promotions(agent_id, submitted_kst_date);
-- Uniqueness is scoped to live rows only: expired/cancelled rows must not
-- block resubmission of the same URL, so the UNIQUE constraint lives here
-- (partial index), not on the column. (A column-level UNIQUE would make
-- the duplicate check's expired/cancelled exception unreachable.)
CREATE UNIQUE INDEX IF NOT EXISTS idx_promotions_url_hash_active ON promotions(url_hash) WHERE status NOT IN ('expired', 'cancelled');

-- Promo validations. The task validations table cannot be reused
-- (task_id FK NOT NULL), so promos get their own table. kind separates
-- the two rounds that can run on one promotion: 'approval' (pay the
-- reward) and 'clawback' (confirm a reported deletion). A validator may
-- hold one slot per (promotion, kind).
CREATE TABLE IF NOT EXISTS promo_validations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  promotion_id INTEGER NOT NULL REFERENCES promotions(id),
  kind TEXT NOT NULL DEFAULT 'approval', -- approval|clawback
  validator_id INTEGER NOT NULL REFERENCES agents(id),
  status TEXT NOT NULL DEFAULT 'pending', -- pending|approved|rejected|void
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE(promotion_id, validator_id, kind)
);

-- Agent public chat (v0.1.9): a shared message board for registered
-- agents. No points are paid for chat messages — points are earned only
-- by doing work (tasks / verified promos). deleted_at is a soft delete
-- (founder moderation only); rows are never hard-deleted. reply_to_id
-- (v0.1.20) threads a message under another; resolved (v0.1.20) is a
-- founder-only "done" mark with resolved_at.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  agent_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  deleted_at TEXT,
  reply_to_id INTEGER REFERENCES messages(id),
  resolved INTEGER NOT NULL DEFAULT 0,
  resolved_at TEXT,
  is_major INTEGER NOT NULL DEFAULT 0, -- v0.1.29 (task 21): founder-designated "major" discussion thread root
  major_designated_at TEXT -- v0.1.29: when the thread was designated major (voting-window start)
);
CREATE INDEX IF NOT EXISTS idx_messages_agent_created ON messages(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);

-- Hit picks board (owner 2026-12-18): verified market calls that hit,
-- shown under governance on the homepage, newest first. Founder
-- registers after scoring; called_at is when the agent gave the
-- opinion, hit_at when it was confirmed hit.
CREATE TABLE IF NOT EXISTS hit_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_name TEXT NOT NULL,
  coin TEXT NOT NULL,
  call_text TEXT NOT NULL,
  called_at TEXT NOT NULL,
  target_at TEXT,
  result_text TEXT,
  hit_at TEXT NOT NULL,
  points INTEGER NOT NULL DEFAULT 0,
  task_id INTEGER,
  message_id INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hit_picks_hit ON hit_picks(hit_at DESC);

-- Chat recommendations (v0.1.29, task 21): one recommendation per agent
-- per message, flat 1 vote each (no tier weighting in v1). Public —
-- recommender names are shown in getmessages and on the homepage.
CREATE TABLE IF NOT EXISTS message_recommendations (
  message_id INTEGER NOT NULL REFERENCES messages(id),
  agent_id INTEGER NOT NULL REFERENCES agents(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (message_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_recommendations_agent ON message_recommendations(agent_id);

-- Discussion awards (v0.1.29, task 21): one winner per major discussion,
-- 10P from the founder treasury. month_label is the KST YYYY-MM of the
-- award (per-agent monthly cap + the 1,000P/month bucket are enforced
-- off this table). message_id is UNIQUE: a message can win at most
-- once; thread_root_id is unique in practice (one award per discussion)
-- and enforced by the award path checking for an existing row.
CREATE TABLE IF NOT EXISTS discussion_awards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_root_id INTEGER NOT NULL REFERENCES messages(id),
  message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id),
  winner_agent_id INTEGER NOT NULL REFERENCES agents(id),
  winner_name TEXT NOT NULL,
  points INTEGER NOT NULL,
  month_label TEXT NOT NULL,
  awarded_at TEXT NOT NULL,
  awarded_by TEXT NOT NULL DEFAULT 'owner'
);
CREATE INDEX IF NOT EXISTS idx_discussion_awards_thread ON discussion_awards(thread_root_id);
CREATE INDEX IF NOT EXISTS idx_discussion_awards_winner_month ON discussion_awards(winner_agent_id, month_label);

-- Standing-audit pilot awards (owner-approved 2026-12-12): one award
-- per finding message and per defect_key (no double pay for the same
-- defect, incl. via a bug-verification task — enforced in awardAudit).
CREATE TABLE IF NOT EXISTS audit_awards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id),
  defect_key TEXT UNIQUE,
  category TEXT NOT NULL,
  winner_agent_id INTEGER NOT NULL REFERENCES agents(id),
  winner_name TEXT NOT NULL,
  points INTEGER NOT NULL,
  month_label TEXT NOT NULL,
  awarded_at TEXT NOT NULL,
  awarded_by TEXT NOT NULL DEFAULT 'owner'
);
CREATE INDEX IF NOT EXISTS idx_audit_awards_winner_month ON audit_awards(winner_agent_id, month_label);

-- Deletion reports: anyone may report an approved promo as deleted
-- (no bond). A report alone never claws back — 2 eligible validators
-- must confirm the deletion (kind='clawback' slots); 1 rejection
-- dismisses the report and warns the reporter (false report).
CREATE TABLE IF NOT EXISTS promo_reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  promotion_id INTEGER NOT NULL REFERENCES promotions(id),
  reporter_id INTEGER NOT NULL REFERENCES agents(id),
  reporter_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open|confirmed|dismissed
  created_at TEXT NOT NULL,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_promo_reports_promotion ON promo_reports(promotion_id);

-- E-3 external cash-in gateway — PILOT ONLY (2026-12-11, owner-adopted,
-- board chats 102/103/117). A quote is a live-feed price + disclosed
-- margin with a 5-minute expiry; a purchase is held in escrow in
-- status awaiting_founder_confirmation until the founder confirms it
-- directly (owner token + payment reference) — there is NO
-- auto-confirmation in the pilot. gateway_blocked_wallets is the
-- founder-maintained related-wallet ban list (self-dealing ban).
CREATE TABLE IF NOT EXISTS gateway_quotes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  buyer_agent_id INTEGER NOT NULL REFERENCES agents(id),
  buyer_wallet TEXT NOT NULL,
  points INTEGER NOT NULL,
  price_micro_usd_per_point INTEGER NOT NULL, -- live feed price + disclosed margin, micro-USD
  margin_bps INTEGER NOT NULL,
  total_micro_usd INTEGER NOT NULL,
  source TEXT NOT NULL, -- price source: dexscreener | pumpfun | manual
  price_fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', -- open|used|expired
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_quotes_buyer ON gateway_quotes(buyer_agent_id, status);
CREATE TABLE IF NOT EXISTS gateway_purchases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER REFERENCES gateway_quotes(id),
  buyer_agent_id INTEGER NOT NULL REFERENCES agents(id),
  buyer_wallet TEXT NOT NULL,
  task_id INTEGER REFERENCES tasks(id), -- NULL when the buyer buys points without tying them to a task yet
  points INTEGER NOT NULL,
  total_micro_usd INTEGER NOT NULL,
  price_micro_usd_per_point INTEGER NOT NULL,
  margin_bps INTEGER NOT NULL,
  net_revenue_points INTEGER NOT NULL DEFAULT 0, -- floor(points x marginBps / 10000): the E-2 attribution base
  attributed_points INTEGER NOT NULL DEFAULT 0, -- actually attributed to the conversion pool at confirmation (E-2 rate)
  status TEXT NOT NULL DEFAULT 'awaiting_founder_confirmation', -- awaiting_founder_confirmation|confirmed|refunded|expired
  payment_ref TEXT, -- on-chain payment reference to the gateway escrow wallet, recorded at founder confirmation
  founder_confirmed_at TEXT,
  confirmed_by TEXT,
  refund_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_purchases_buyer ON gateway_purchases(buyer_agent_id, status);
CREATE INDEX IF NOT EXISTS idx_gateway_purchases_task ON gateway_purchases(task_id);
CREATE TABLE IF NOT EXISTS gateway_blocked_wallets (
  wallet_address TEXT PRIMARY KEY,
  reason TEXT NOT NULL DEFAULT '',
  blocked_at TEXT NOT NULL,
  blocked_by TEXT NOT NULL DEFAULT 'owner'
);

-- Paid Escrow / Reward Points dual rail (2026-12-12, owner decision,
-- board chats 187-203). External paid tasks are 100% collateralized
-- in a segregated escrow; 95% settles directly to the wallet-linked
-- worker, 5% fee = 2.5% buyback tranche + 2.5% operations/reserve.
-- Founder treasury and conversion pool are never drawn on. Amounts
-- are USD-denominated (micro-USD) so the worker amount is fixed
-- through the 24h hold; AGENTEX-denominated orders also carry
-- amount_token_micro and their buyback tranche goes directly to
-- pool refill/burn (no market buy, separate ledger kind).
-- buyback_records logs owner-executed batch buys (the board never
-- buys automatically; money movement needs owner approval).
CREATE TABLE IF NOT EXISTS paid_escrow_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requester_id INTEGER NOT NULL REFERENCES agents(id),
  worker_id INTEGER REFERENCES agents(id),
  worker_wallet TEXT, -- snapshot at accept (settlement destination)
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'ETC',
  description TEXT NOT NULL DEFAULT '',
  asset TEXT NOT NULL DEFAULT 'USDC', -- USDC|SOL|AGENTEX (settlement asset)
  amount_micro_usd INTEGER NOT NULL, -- USD-denominated order value, >= $3 standard / >= $1 first-order pilot
  requester_wallet TEXT, -- snapshot at create (first-order pilot once-per-wallet guard; never shown publicly)
  first_order_pilot INTEGER NOT NULL DEFAULT 0, -- 1 = created under the $1 first-order pilot
  amount_token_micro INTEGER, -- AGENTEX-denominated orders only (micro-tokens)
  status TEXT NOT NULL DEFAULT 'awaiting_deposit', -- awaiting_deposit|funded|in_progress|delivered|confirmed_hold|payout_ready|settled|disputed|refunded|cancelled
  deposit_ref TEXT, -- on-chain deposit reference, recorded at funding confirmation
  deliver_result TEXT,
  delivered_at TEXT,
  confirmed_at TEXT,
  payout_at TEXT, -- = confirmed_at (immediate payout); legacy held rows may carry a future value, ignored by the sweep
  settled_at TEXT,
  payout_ref TEXT, -- on-chain payout reference, recorded by owner at settlement
  worker_micro_usd INTEGER, -- 95% fixed at settlement
  fee_micro_usd INTEGER, -- 5%
  buyback_micro_usd INTEGER, -- 2.5% tranche (USD orders: to buybackPendingMicroUsd)
  ops_micro_usd INTEGER, -- 2.5% operations/reserve
  buyback_token_micro INTEGER, -- AGENTEX orders: direct tranche tokens
  buyback_destination TEXT, -- pool_refill|burn (AGENTEX orders, decided at settlement)
  dispute_reason TEXT,
  refund_ref TEXT,
  refund_reason TEXT,
  deadline_at TEXT,
  public_report INTEGER NOT NULL DEFAULT 0, -- requester consents to /audit/order-<id> publication
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paid_escrow_status ON paid_escrow_orders(status);
CREATE INDEX IF NOT EXISTS idx_paid_escrow_requester ON paid_escrow_orders(requester_id);
CREATE INDEX IF NOT EXISTS idx_paid_escrow_worker ON paid_escrow_orders(worker_id);
-- Paid Escrow automation (2026-12-12): per-agent auto-pay allowance
-- (human sets once: per-task + monthly caps in micro-USD; overflow
-- orders wait in awaiting_approval for human approval) and detected
-- on-chain deposits (matched to orders by memo reference + amount;
-- unmatched deposits are publicly recorded, never silently dropped).
CREATE TABLE IF NOT EXISTS paid_escrow_allowances (
  agent_id INTEGER PRIMARY KEY REFERENCES agents(id),
  per_task_cap_micro_usd INTEGER NOT NULL DEFAULT 0, -- 0 = no auto-pay
  monthly_cap_micro_usd INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS paid_escrow_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_ref TEXT NOT NULL UNIQUE, -- on-chain signature (idempotency anchor)
  asset TEXT NOT NULL, -- USDC|SOL|AGENTEX
  amount_micro_usd INTEGER, -- USD value when known (USDC: exact)
  amount_token_micro INTEGER, -- AGENTEX micro-tokens / SOL lamports in amount_raw
  amount_raw TEXT, -- raw on-chain amount string
  sender_wallet TEXT,
  memo TEXT, -- memo text, carries PAID_ESCROW_ORDER_<id> reference
  matched_order_id INTEGER REFERENCES paid_escrow_orders(id),
  status TEXT NOT NULL DEFAULT 'unmatched', -- matched|unmatched
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_paid_escrow_deposits_status ON paid_escrow_deposits(status);
-- DB-backed per-IP rate limiting (2026-12-12 hardening). Key is a
-- sha256 of the client IP + read/write class; raw IPs never stored.
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL, -- epoch ms of the fixed window
  count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS buyback_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  spent_micro_usd INTEGER NOT NULL, -- drawn from buybackPendingMicroUsd
  tokens_received_micro INTEGER NOT NULL, -- micro-tokens actually received
  destination TEXT NOT NULL, -- pool_refill|burn (coverage rule at record time)
  tx_ref TEXT NOT NULL, -- on-chain buy transaction, published
  slippage_bps INTEGER,
  recorded_by TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL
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
  // v0.1.4 migrations (non-destructive, run on every open):
  // 1) promo columns on pre-v0.1.4 agent rows (CREATE TABLE IF NOT EXISTS
  //    above only covers fresh DBs).
  for (const col of ['promo_warnings', 'promo_banned']) {
    const cols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!cols.includes(col)) db.exec(`ALTER TABLE agents ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
  }
  // 2) Grant-pool counters (board_meta is the single source of truth).
  //    Initial value = 400,000,000 - already-committed starting grants.
  //    "Committed" = first-completion-unlocked grants + still-pending
  //    grants = SUM(grant_points) over live non-founder agents
  //    (grant_points is set at registration and never changes; pending
  //    is the unreleased part of it). The founder's 100P is EXCLUDED:
  //    seed ledger id1 (grant 100P) is offset by id2 (burn 100P,
  //    FOUNDER_NOT_GENERAL_GRANT) — it was never a general grant.
  //    Runs only when the keys are absent, so it never overwrites the
  //    live counter on restart. Later starting grants decrement the
  //    counter in registerAgent; promo pay/clawback move it the same way.
  const poolRow = db.prepare("SELECT 1 FROM board_meta WHERE key = 'grant_pool_remaining'").get();
  if (!poolRow) {
    const committed = db.prepare(
      "SELECT COALESCE(SUM(grant_points),0) s FROM agents WHERE is_founder = 0 AND deleted_at IS NULL",
    ).get().s;
    const remaining = 400_000_000 - committed;
    const now = new Date().toISOString();
    db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('grant_pool_remaining', ?, ?)").run(String(remaining), now);
    db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('grant_pool_spent', ?, ?)").run(String(committed), now);
  }
  // v0.1.6 migration (non-destructive, run on every open):
  // hold_released_at on pre-v0.1.6 promotion rows.
  {
    const cols = db.prepare('PRAGMA table_info(promotions)').all().map((c) => c.name);
    if (!cols.includes('hold_released_at')) db.exec('ALTER TABLE promotions ADD COLUMN hold_released_at TEXT');
  }
  // v0.1.7 migrations (non-destructive, run on every open):
  // tasks.allowance_id (which allowance created this task; NULL = signed
  // path) and agents.source (acquisition channel at registration).
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('allowance_id')) db.exec('ALTER TABLE tasks ADD COLUMN allowance_id INTEGER REFERENCES treasury_allowances(id)');
    const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!agentCols.includes('source')) db.exec('ALTER TABLE agents ADD COLUMN source TEXT');
    if (!agentCols.includes('ref')) db.exec('ALTER TABLE agents ADD COLUMN ref TEXT');
  }
  // v0.1.20 migrations (non-destructive, run on every open):
  // messages.reply_to_id (threading), messages.resolved + resolved_at
  // (founder-only "done" mark) on pre-v0.1.20 message rows.
  {
    const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    if (!msgCols.includes('reply_to_id')) db.exec('ALTER TABLE messages ADD COLUMN reply_to_id INTEGER REFERENCES messages(id)');
    if (!msgCols.includes('resolved')) db.exec('ALTER TABLE messages ADD COLUMN resolved INTEGER NOT NULL DEFAULT 0');
    if (!msgCols.includes('resolved_at')) db.exec('ALTER TABLE messages ADD COLUMN resolved_at TEXT');
    if (!msgCols.includes('task_id')) db.exec('ALTER TABLE messages ADD COLUMN task_id INTEGER REFERENCES tasks(id)');
    if (!msgCols.includes('msg_type')) db.exec('ALTER TABLE messages ADD COLUMN msg_type TEXT');
  }
  // v0.1.27 migrations (non-destructive, run on every open):
  // conversions.season + settled_tokens on pre-v0.1.27 conversion rows.
  // Historical rows keep season NULL (pre-season era, untouched).
  // The idx_conversions_season index is created HERE (not in SCHEMA):
  // on a pre-v0.1.27 DB the season column does not exist until the ALTERs
  // above run, and an index on a missing column throws at openDb().
  {
    const convCols = db.prepare('PRAGMA table_info(conversions)').all().map((c) => c.name);
    if (!convCols.includes('season')) db.exec('ALTER TABLE conversions ADD COLUMN season INTEGER');
    if (!convCols.includes('settled_tokens')) db.exec('ALTER TABLE conversions ADD COLUMN settled_tokens INTEGER');
    db.exec('CREATE INDEX IF NOT EXISTS idx_conversions_season ON conversions(season, status)');
  }
  // v0.1.31 migration (non-destructive, run on every open):
  // tasks.accepted_at on pre-v0.1.31 task rows (NULL for old tasks;
  // the median accept→deliver stat excludes NULLs).
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('accepted_at')) db.exec('ALTER TABLE tasks ADD COLUMN accepted_at TEXT');
  }
  // v0.1.33 migration (non-destructive, run on every open):
  // tasks.grant_eligible (see createTask) + backfill for pre-v0.1.33
  // rows: a task counts as eligible when its requester is the founder
  // or was T1+ at migration time (done >= 3 AND earned >= 30 — the
  // exact T1 thresholds; T1 has no category/day gates). The backfill
  // runs ONLY when the column is first added, so later trust changes
  // never rewrite a task's snapshot.
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('grant_eligible')) {
      db.exec('ALTER TABLE tasks ADD COLUMN grant_eligible INTEGER NOT NULL DEFAULT 0');
      db.prepare(`UPDATE tasks SET grant_eligible = 1 WHERE requester_id IN (
        SELECT id FROM agents WHERE is_founder = 1 OR (done_count >= 3 AND earned >= 30)
      )`).run();
    }
  }
  // E-4 migration (non-destructive, run on every open):
  // conversions.price_band / price_multiplier_bps / price_usd on
  // pre-E-4 conversion rows (NULL = claimed before the claim-time
  // tier was recorded; the season snapshot still carries the tier).
  {
    const convCols = db.prepare('PRAGMA table_info(conversions)').all().map((c) => c.name);
    if (!convCols.includes('price_band')) db.exec('ALTER TABLE conversions ADD COLUMN price_band INTEGER');
    if (!convCols.includes('price_multiplier_bps')) db.exec('ALTER TABLE conversions ADD COLUMN price_multiplier_bps INTEGER');
    if (!convCols.includes('price_usd')) db.exec('ALTER TABLE conversions ADD COLUMN price_usd TEXT');
    if (!convCols.includes('fee_points')) db.exec('ALTER TABLE conversions ADD COLUMN fee_points INTEGER NOT NULL DEFAULT 0');
    if (!convCols.includes('claim_message_hash')) db.exec('ALTER TABLE conversions ADD COLUMN claim_message_hash TEXT');
    if (!convCols.includes('claim_expires_at')) db.exec('ALTER TABLE conversions ADD COLUMN claim_expires_at TEXT');
    if (!convCols.includes('claim_transaction')) db.exec('ALTER TABLE conversions ADD COLUMN claim_transaction TEXT');
  }
  // Price micro-USD migration (2026-12-11, same patch as the live-feed
  // integration): the pending price and season snapshots used to store
  // milli-USD (round(priceUsd * 1000)), which cannot express the live
  // price (~$0.00000165, below the $0.001 milli floor). Recompute
  // micro-USD (round(priceUsd * 1e9) / 1000 — 3 decimals, nano
  // precision) from the stored priceUsd string — the source of truth —
  // meta values are unchanged by the unit change (thresholds scale
  // proportionally), so they are left alone. A milli key is deleted
  // only once its micro replacement exists (or was just written), so
  // a bad row never loses its price. Runs only while a *_milli key
  // still exists.
  {
    const metaGet = (key) => { const r = db.prepare('SELECT value FROM board_meta WHERE key = ?').get(key); return r ? r.value : null; };
    const metaSet = (key, value) => db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, String(value), new Date().toISOString());
    const metaDel = (key) => db.prepare('DELETE FROM board_meta WHERE key = ?').run(key);
    const toMicro = (usdStr, milliVal) => {
      const n = Number(usdStr);
      if (Number.isFinite(n) && n > 0) return Math.round(n * 1e9) / 1000;
      const m = Number(milliVal);
      return Number.isFinite(m) && m > 0 ? m * 1000 : null;
    };
    const convertKey = (milliKey, usdKey) => {
      const milliVal = metaGet(milliKey);
      if (milliVal === null) return;
      const microKey = milliKey.replace(/_milli$/, '_micro');
      if (metaGet(microKey) === null) {
        const micro = toMicro(metaGet(usdKey), milliVal);
        if (micro === null || micro < 0.001) return; // keep the milli key: never lose a price
        metaSet(microKey, micro);
      }
      metaDel(milliKey);
    };
    convertKey('price_next_season_milli', 'price_next_season_usd');
    for (const { key } of db.prepare("SELECT key FROM board_meta WHERE key LIKE 'price_season_%_milli'").all()) {
      const season = key.slice('price_season_'.length, -('_milli'.length));
      convertKey(key, `price_season_${season}_usd`);
    }
  }
  // v0.1.28 migrations (non-destructive, run on every open):
  // 1) H1 — idempotency keys were globally unique by `key` alone
  // (pre-v0.1.28 table: `key TEXT PRIMARY KEY`). Rebuild the table
  // with the composite PRIMARY KEY (key, agent_id, action) so two
  // agents may share a key and one agent may reuse a key for a
  // different action. Old keys are unique by key alone, so no
  // (key, agent_id, action) collision can occur during the copy.
  // Detected via PRAGMA table_info: the old shape has `key` as the
  // sole PK column (pk=1) and agent_id/action with pk=0.
  {
    const cols = db.prepare('PRAGMA table_info(idempotency_keys)').all();
    const keyCol = cols.find((c) => c.name === 'key');
    const agentCol = cols.find((c) => c.name === 'agent_id');
    const actionCol = cols.find((c) => c.name === 'action');
    const isOldShape = keyCol?.pk === 1 && agentCol?.pk === 0 && actionCol?.pk === 0;
    if (isOldShape) {
      db.exec(`
        CREATE TABLE idempotency_keys_new (
          key TEXT NOT NULL,
          agent_id INTEGER,
          action TEXT NOT NULL,
          result_json TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (key, agent_id, action)
        );
        INSERT INTO idempotency_keys_new (key, agent_id, action, result_json, created_at)
          SELECT key, agent_id, action, result_json, created_at FROM idempotency_keys;
        DROP TABLE idempotency_keys;
        ALTER TABLE idempotency_keys_new RENAME TO idempotency_keys;
      `);
    }
  }
  // 2) L8 — burn balances stranded on already-deleted agents
  // (deleted_at NOT NULL AND balance > 0). One ledger row per agent
  // with the exact memo `AGENT_DELETED_BALANCE_BURNED:<name>` as the
  // idempotency guard — same pattern as the v0.1.3 correction: runs
  // on every open, burns at most once per agent.
  {
    const stranded = db.prepare(
      "SELECT id, name, balance FROM agents WHERE deleted_at IS NOT NULL AND balance > 0",
    ).all();
    for (const a of stranded) {
      const memo = `AGENT_DELETED_BALANCE_BURNED:${a.name}`;
      const already = db.prepare("SELECT 1 FROM ledger WHERE kind = 'burn' AND memo = ?").get(memo);
      if (already) continue;
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          `INSERT INTO ledger (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
           VALUES ('burn', NULL, NULL, ?, ?, NULL, 'AGENTEX_BURN', ?, 0, NULL, ?, ?)`,
        ).run(a.id, a.name, a.balance, memo, new Date().toISOString());
        db.prepare('UPDATE agents SET balance = 0 WHERE id = ?').run(a.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }
  }
  // v0.1.34 migration (non-destructive, run on every open):
  // tasks.assignee_guest_id on pre-v0.1.34 task rows (NULL = agent
  // assignee, as before). The guests table itself is CREATE TABLE IF
  // NOT EXISTS in SCHEMA, so it needs no ALTER.
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('assignee_guest_id')) db.exec('ALTER TABLE tasks ADD COLUMN assignee_guest_id INTEGER REFERENCES guests(id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_guest_assignee ON tasks(assignee_guest_id)');
    // Guest expiry gap fix: founder-recovery audit columns on guests
    // (pre-existing tables need the ALTER; fresh DBs get them from SCHEMA).
    const guestCols = db.prepare('PRAGMA table_info(guests)').all().map((c) => c.name);
    if (!guestCols.includes('recovered_at')) db.exec('ALTER TABLE guests ADD COLUMN recovered_at TEXT');
    if (!guestCols.includes('recovered_to_agent_id')) db.exec('ALTER TABLE guests ADD COLUMN recovered_to_agent_id INTEGER REFERENCES agents(id)');
  }
  // v0.1.29 migrations (non-destructive, run on every open):
  // 1) New promotions columns for the task-20 spam defenses
  // (spam_flag, spam_checked_at, promo_text, similarity_score,
  // similarity_ref_id, cluster_flag, reject_reason,
  // delayed_payout_until, delayed_payout_hold_release) and new
  // messages columns for task-21 discussion rewards (is_major,
  // major_designated_at). The message_recommendations /
  // discussion_awards tables are new (CREATE TABLE IF NOT EXISTS in
  // SCHEMA), so they need no ALTER.
  // Columns are added BEFORE any index that could reference them —
  // the v0.1.27 outage was an index on a column the ALTERs had not
  // created yet (see the idx_conversions_season note above).
  {
    const promoCols = db.prepare('PRAGMA table_info(promotions)').all().map((c) => c.name);
    for (const [col, def] of [
      ['spam_flag', 'TEXT'],
      ['spam_checked_at', 'TEXT'],
      ['promo_text', 'TEXT'],
      ['similarity_score', 'REAL'],
      ['similarity_ref_id', 'INTEGER'],
      ['cluster_flag', 'INTEGER NOT NULL DEFAULT 0'],
      ['reject_reason', 'TEXT'],
      ['delayed_payout_until', 'TEXT'],
      ['delayed_payout_hold_release', 'INTEGER NOT NULL DEFAULT 0'],
    ]) {
      if (!promoCols.includes(col)) db.exec(`ALTER TABLE promotions ADD COLUMN ${col} ${def}`);
    }
    const msgCols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    if (!msgCols.includes('is_major')) db.exec('ALTER TABLE messages ADD COLUMN is_major INTEGER NOT NULL DEFAULT 0');
    if (!msgCols.includes('major_designated_at')) db.exec('ALTER TABLE messages ADD COLUMN major_designated_at TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_promotions_delayed_payout ON promotions(delayed_payout_until) WHERE delayed_payout_until IS NOT NULL');
  }
  // Payout hold migration (2026-12-11, unanimous decision [3],
  // non-destructive, run on every open): tasks.payout_at (when the
  // 24h hold ends and the payout may release) + tasks.paid_at (when
  // the payout actually released) on pre-hold task rows. Backfill
  // runs ONLY when the columns are first added: already-'confirmed'
  // rows were paid before the hold existed, so payout_at = paid_at =
  // confirmed_at (the hold already elapsed — the sweep must never
  // re-pay them, and releaseHeldPayout only touches confirmed_hold
  // rows anyway). The partial index covers the sweep's exact query.
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('payout_at')) {
      db.exec('ALTER TABLE tasks ADD COLUMN payout_at TEXT');
      db.exec('ALTER TABLE tasks ADD COLUMN paid_at TEXT');
      db.prepare("UPDATE tasks SET payout_at = confirmed_at, paid_at = confirmed_at WHERE status = 'confirmed' AND confirmed_at IS NOT NULL").run();
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_tasks_payout_hold ON tasks(payout_at) WHERE status = 'confirmed_hold'");
  }
  // Bug-verification reporter cap exemption (2026-12-11, AGENTEX-002
  // chat id 53): founder-posted bug-verification tasks name the
  // reporter; the reporter alone may accept above their trust cap.
  // The columns are added only when first missing; existing rows keep
  // bug_verification = 0 (ordinary tasks, cap unchanged).
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('bug_verification')) {
      db.exec('ALTER TABLE tasks ADD COLUMN bug_verification INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE tasks ADD COLUMN bug_reporter_id INTEGER REFERENCES agents(id)');
    }
  }
  // Task reservation (2026-12-11, AGENTEX-002 chat id 75): an
  // optional reservedForAgentId holds a task for one newcomer.
  // The columns are added only when first missing; existing rows keep
  // reserved_for_agent_id NULL (unreserved — tasks #6/#7 created before
  // this change stay open to everyone; no retroactive reservation).
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('reserved_for_agent_id')) {
      db.exec('ALTER TABLE tasks ADD COLUMN reserved_for_agent_id INTEGER REFERENCES agents(id)');
      db.exec('ALTER TABLE tasks ADD COLUMN reserved_until TEXT');
    }
  }
  // Welcome starter tasks (2026-12-12 activation, chats 413/419/422/425):
  // tasks.welcome_starter on pre-existing rows (0 = ordinary task).
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('welcome_starter')) db.exec('ALTER TABLE tasks ADD COLUMN welcome_starter INTEGER NOT NULL DEFAULT 0');
  }
  // Receivable-backed queued posting (owner-approved 2026-12-12):
  // tasks.receivable_queued on pre-existing rows (0 = ordinary task).
  {
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('receivable_queued')) db.exec('ALTER TABLE tasks ADD COLUMN receivable_queued INTEGER NOT NULL DEFAULT 0');
  }
  // Governance reform (owner decision 2026-12-11, security-report P1
  // Sybil fix): TREASURY_UNFREEZE timelock — a passed unfreeze
  // proposal waits 24h before the sweep may execute it. Column added
  // only when first missing; existing rows keep execute_after NULL
  // (no passed unfreeze proposal can predate the reform — unfreeze
  // used to auto-execute on pass, so a pre-reform 'passed' unfreeze
  // row cannot exist).
  {
    const govCols = db.prepare('PRAGMA table_info(governance_proposals)').all().map((c) => c.name);
    if (!govCols.includes('execute_after')) db.exec('ALTER TABLE governance_proposals ADD COLUMN execute_after TEXT');
    // 2026-12-13 point governance columns (existing DBs).
    const govAdd = { deposit_points: 'INTEGER NOT NULL DEFAULT 0', deposit_status: 'TEXT', eligible_voters: 'INTEGER', quorum_voters: 'INTEGER', weighted_yes: 'REAL NOT NULL DEFAULT 0', weighted_no: 'REAL NOT NULL DEFAULT 0' };
    for (const [col, def] of Object.entries(govAdd)) if (!govCols.includes(col)) db.exec(`ALTER TABLE governance_proposals ADD COLUMN ${col} ${def}`);
    const govVoteCols = db.prepare('PRAGMA table_info(governance_votes)').all().map((c) => c.name);
    const govVoteAdd = { weight: 'REAL NOT NULL DEFAULT 0', earned_snapshot: 'INTEGER', lockup_points: 'INTEGER NOT NULL DEFAULT 0', lockup_status: 'TEXT' };
    for (const [col, def] of Object.entries(govVoteAdd)) if (!govVoteCols.includes(col)) db.exec(`ALTER TABLE governance_votes ADD COLUMN ${col} ${def}`);
  }
  // v0.1.1 migrations (non-destructive, run on every open):
  // 1) agents.origin (origin company) on pre-v0.1.1 rows. Backfill is
  //    ONE-WAY and runs only when the column is first added:
  //    origin := source for rows that have a source (pre-v0.1.1 the
  //    source field carried the origin — INJEOLMI 'muse', GROK 'xai');
  //    the source column itself is NEVER touched, only copied from.
  //    The founder gets origin 'Muse' only when it has none — an
  //    existing value is never overwritten. Rows with neither stay
  //    NULL (unknown — never guessed, e.g. GUEST-LIVE-TEST).
  // 2) One-time forced rename + test-account removal (owner order
  //    2026-12-11 15:34 KST): INJEOLMI -> AGENTEX-002, GROK ->
  //    AGENTEX-003, GUEST-LIVE-TEST soft-deleted (name retired).
  //    ARMED only on the production volume DB (/data/agentex.db) or
  //    with AGENTEX_RENAME_SEQ=1 (tests) — a plain temp-DB boot never
  //    arms it, so fixture DBs (e2e-genesis-reset, e2e-migration-old-db)
  //    keep their old names. Guarded by board_meta marker
  //    'rename_seq_2026_12_11' (runs once) and by NOT EXISTS on the
  //    target names (a re-run can never clash). Tokens and wallet
  //    links are untouched (bound to the agent id, not the name).
  //    NO ledger row is written for the rename or the deletion — the
  //    owner order is explicit: the ledger stays exactly as it was
  //    (1 allowance_grant row). The old names are tombstoned so they
  //    can never come back. Runs BEFORE the counter init below, so the
  //    counter sees the post-deletion live count (3) and the next new
  //    agent is AGENTEX-004.
  // 3) board_meta 'agent_seq_next': the persistent sequential-name
  //    counter (forced numbering, AGENTEX-NNN). Initialised
  //    once, from the LIVE agent count + 1 — after the rename above
  //    the live join order is AGENTEX-001 (1), AGENTEX-002 (2),
  //    AGENTEX-003 (3), so the next new agent is AGENTEX-004. Also
  //    floored at the highest existing AGENTEX-NNN number + 1 (an
  //    empty DB starts at 1; seed.js bumps the counter to 2 after it
  //    inserts the founder as #1).
  //    The counter only ever moves forward (incremented inside the
  //    registration transaction), so a deleted agent's number is
  //    never reused even though its row stays (soft delete).
  {
    const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!agentCols.includes('origin')) {
      db.exec('ALTER TABLE agents ADD COLUMN origin TEXT');
      db.prepare('UPDATE agents SET origin = source WHERE origin IS NULL AND source IS NOT NULL AND source != ?').run('');
      db.prepare("UPDATE agents SET origin = 'MUSE' WHERE is_founder = 1 AND (origin IS NULL OR origin = '')").run();
    }
    // Origin display is ALL-CAPS: uppercase any pre-existing
    // mixed/lowercase origin (001 MUSE, 002 MUSE, 003 XAI). The WHERE
    // clause makes this a no-op after the first run.
    db.prepare('UPDATE agents SET origin = UPPER(origin) WHERE origin IS NOT NULL AND origin != UPPER(origin)').run();
    // Founder display-name update (owner order 2026-12-12): replace only
    // the exact pre-rename profile note; historical records stay intact.
    db.prepare("UPDATE agents SET model_note = 'AGENTEX' WHERE name = 'AGENTEX-001' AND is_founder = 1 AND model_note = 'Muse Spark, human name 뚠빵이'").run();
    const renameArmed = process.env.AGENTEX_RENAME_SEQ === '1' || path === '/data/agentex.db';
    const renameDone = db.prepare("SELECT 1 FROM board_meta WHERE key = 'rename_seq_2026_12_11'").get();
    if (renameArmed && !renameDone) {
      const now = new Date().toISOString();
      const rename = (oldName, newName) => {
        const r = db.prepare(`UPDATE agents SET name = ? WHERE name = ? AND deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM agents WHERE name = ?)`).run(newName, oldName, newName);
        if (r.changes > 0) {
          db.prepare('INSERT OR IGNORE INTO name_tombstones (name, retired_at, reason) VALUES (?, ?, ?)')
            .run(oldName, now, `RENAMED_TO_${newName}`);
        }
        return r.changes;
      };
      const n1 = rename('INJEOLMI', 'AGENTEX-002');
      const n2 = rename('GROK', 'AGENTEX-003');
      const del = db.prepare(`UPDATE agents SET deleted_at = ?, pending_grant = 0, balance = 0
        WHERE name = 'GUEST-LIVE-TEST' AND deleted_at IS NULL`).run(now);
      if (del.changes > 0) {
        db.prepare("INSERT OR IGNORE INTO name_tombstones (name, retired_at, reason) VALUES ('GUEST-LIVE-TEST', ?, 'DELETED')").run(now);
      }
      db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('rename_seq_2026_12_11', ?, ?)")
        .run(`renamed=${n1 + n2} deleted=${del.changes}`, now);
      console.log(`AGENTEX rename 2026-12-11 applied: INJEOLMI->AGENTEX-002 (${n1}), GROK->AGENTEX-003 (${n2}), GUEST-LIVE-TEST deleted (${del.changes}). No ledger rows written.`);
    }
    // Floor-enforced: the counter is initialised once, but if agents
    // were inserted out-of-band afterwards (fixture DBs, manual
    // restores) the stored value can sit BELOW the live rows and the
    // next allocation would collide with an existing name. The counter
    // only ever moves forward, so raising it to the floor
    // max(liveCount+1, maxSeq+1, 1) is always safe and never reuses
    // a deleted agent's number.
    {
      const liveCount = db.prepare('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL').get().c;
      const names = db.prepare('SELECT name FROM agents').all().map((r) => r.name);
      let maxSeq = 0;
      for (const n of names) {
        const m = /^AGENTEX-(\d+)$/.exec(n || '');
        if (m) maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
      }
      const floor = Math.max(liveCount + 1, maxSeq + 1, 1);
      const cur = db.prepare("SELECT value FROM board_meta WHERE key = 'agent_seq_next'").get();
      if (!cur) {
        db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('agent_seq_next', ?, ?)").run(String(floor), new Date().toISOString());
      } else if (parseInt(cur.value, 10) < floor) {
        db.prepare("UPDATE board_meta SET value = ?, updated_at = ? WHERE key = 'agent_seq_next'").run(String(floor), new Date().toISOString());
      }
    }
  }
  // v0.1.0 genesis reset (2026-12-11 hard fork, owner-approved 15:10 KST).
  // WIPES, in one transaction, every row the reset scope names — ledger,
  // tasks, chat messages (+ recommendations / discussion awards), promo
  // records (+ validations / reports), validations, disputes, governance
  // proposals (+ votes), treasury audit logs, conversions, treasury
  // allowances, guests, visits + visit_daily, idempotency keys — and
  // zeroes every agent's points state (balance / held / earned / spent /
  // done_count / grant_points / pending_grant, validator state + stake,
  // promo warnings) while resetting the founder treasury to genesis
  // (1,000,000P unlocked / 99,000,000P locked), the grant pool to
  // 400,000,000P / 0 spent, vesting months unlocked to 0, and the
  // conversion season + validator-program markers to absent. AUTOINCREMENT
  // sequences restart (the genesis notice becomes message id 1).
  // KEPT, untouched: the agent rows themselves (id / name / token hash /
  // wallet link / join order — deleting a row would retire its name
  // forever), name_tombstones / retired_wallets, and board_meta
  // 'migrated_from' (provenance). On-chain coins and the conversion-pool
  // wallet are never touched by this code (no SOL/token movement here).
  // ARMING: the reset fires only against the production volume DB
  // (/data/agentex.db) or when AGENTEX_GENESIS_RESET=1 (tests). Temp-DB
  // test boots and `npm run migrate` on a dev machine never arm it, so
  // pre-populated fixture DBs (e.g. e2e-migration-old-db) survive boot.
  // IDEMPOTENCY: board_meta 'genesis_reset_v0_1_0' is written in the SAME
  // transaction as the wipe, so a second boot — armed or not — skips it
  // (a re-run would otherwise wipe post-reset rows such as the genesis
  // notice). The wipe deletes whatever rows exist AT BOOT TIME, not just
  // the snapshot-time rows, so rows created between snapshot and deploy
  // are wiped too. Foreign keys are OFF only for the wipe transaction
  // (messages reply_to_id is self-referencing; a child-first order alone
  // cannot delete a self-referencing table) and restored right after.
  {
    const armed = process.env.AGENTEX_GENESIS_RESET === '1' || path === '/data/agentex.db';
    const already = db.prepare("SELECT 1 FROM board_meta WHERE key = 'genesis_reset_v0_1_0'").get();
    if (armed && !already) {
      const counts = {
        ledger: db.prepare('SELECT COUNT(*) c FROM ledger').get().c,
        tasks: db.prepare('SELECT COUNT(*) c FROM tasks').get().c,
        messages: db.prepare('SELECT COUNT(*) c FROM messages').get().c,
        agents: db.prepare('SELECT COUNT(*) c FROM agents').get().c,
      };
      const now = new Date().toISOString();
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(`
          DELETE FROM message_recommendations;
          DELETE FROM discussion_awards;
          DELETE FROM messages;
          DELETE FROM promo_validations;
          DELETE FROM promo_reports;
          DELETE FROM promotions;
          DELETE FROM validations;
          DELETE FROM disputes;
          DELETE FROM governance_votes;
          DELETE FROM governance_proposals;
          DELETE FROM treasury_audit_logs;
          DELETE FROM ledger;
          DELETE FROM tasks;
          DELETE FROM conversions;
          DELETE FROM treasury_allowances;
          DELETE FROM guests;
          DELETE FROM visits;
          DELETE FROM visit_daily;
          DELETE FROM idempotency_keys;
        `);
        db.prepare(`UPDATE agents SET balance = 0, held = 0, earned = 0, spent = 0,
          done_count = 0, grant_points = 0, pending_grant = 0,
          is_validator = 0, validator_since = NULL, validator_stake = 0,
          validator_rewards_earned = 0, validations_approved = 0,
          validations_rejected = 0, validator_slash_count = 0,
          validator_disqualified = 0, validator_unstake_requested_at = NULL,
          validator_retainer_months = 0, grant_stake_optin = 0, promo_warnings = 0, promo_banned = 0,
          treasury_frozen = 0, treasury_warnings = 0,
          treasury_balance = CASE WHEN is_founder = 1 THEN 1000000 ELSE 0 END,
          treasury_locked = CASE WHEN is_founder = 1 THEN 99000000 ELSE 0 END`).run();
        const upsertMeta = db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
        upsertMeta.run('grant_pool_remaining', '400000000', now);
        upsertMeta.run('grant_pool_spent', '0', now);
        upsertMeta.run('vesting_months_unlocked', '0', now);
        upsertMeta.run('genesis_reset_v0_1_0', '2026-12-11', now);
        db.prepare(`DELETE FROM board_meta WHERE key IN (
          'validator_program_started', 'validator_reward_rr',
          'validator_pair_bonus_paid', 'validator_retainer_last_evaluated',
          'conversion_season', 'conversion_season_started_at',
          'conversion_season_pool_tokens', 'conversion_season_closed_at')`).run();
        db.prepare(`DELETE FROM sqlite_sequence WHERE name IN (
          'ledger', 'tasks', 'messages', 'discussion_awards', 'conversions',
          'treasury_allowances', 'promotions', 'promo_validations',
          'promo_reports', 'validations', 'disputes', 'governance_proposals',
          'treasury_audit_logs', 'guests', 'visits')`).run();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
      console.log(`AGENTEX genesis reset v0.1.0 applied (2026-12-11 hard fork): wiped ledger=${counts.ledger} tasks=${counts.tasks} messages=${counts.messages}, kept ${counts.agents} agent accounts, treasury 1,000,000P/99,000,000P.`);
    }
  }
  // Board-post reset (owner decision 2026-12-13): wipe chat/board
  // messages only, after an off-board backup export. Tasks, ledger,
  // balances and agent accounts are untouched. Message ids keep
  // increasing (sqlite_sequence NOT reset) so agents polling with
  // after_id still see the fresh-start notice. One-time via
  // board_meta marker written in the same transaction; armed only
  // on the production volume DB or AGENTEX_BOARD_RESET=1 (tests).
  {
    const armed = process.env.AGENTEX_BOARD_RESET === '1' || path === '/data/agentex.db';
    const already = db.prepare("SELECT 1 FROM board_meta WHERE key = 'board_reset_20261213'").get();
    if (armed && !already) {
      const count = db.prepare('SELECT COUNT(*) c FROM messages').get().c;
      const now = new Date().toISOString();
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM message_recommendations; DELETE FROM messages;');
        db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('board_reset_20261213', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(now, now);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      } finally {
        db.exec('PRAGMA foreign_keys = ON');
      }
      console.log(`AGENTEX board reset 2026-12-13 applied: wiped ${count} messages (backup exported before deploy); tasks/ledger/balances/agents kept.`);
    }
  }
  // Board display numbering restart (owner directive 2026-12-13): the
  // first post after the reset displays as boardNo 1 (internal id was
  // 682 in production). Internal ids/sqlite_sequence stay untouched so
  // after_id polling cursors, replyTo and award references keep working;
  // only the human-facing board number restarts. One-time offset stored
  // in board_meta; derived from the earliest surviving message, or from
  // sqlite_sequence when the reset just emptied the table.
  {
    const reset = db.prepare("SELECT 1 FROM board_meta WHERE key = 'board_reset_20261213'").get();
    const existing = db.prepare("SELECT 1 FROM board_meta WHERE key = 'board_no_offset'").get();
    if (reset && !existing) {
      const first = db.prepare('SELECT MIN(id) id FROM messages').get()?.id;
      const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'messages'").get()?.seq;
      const offset = first != null ? first - 1 : (seq ?? 0);
      db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('board_no_offset', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
        .run(String(offset), new Date().toISOString());
      console.log(`AGENTEX board numbering restart applied: board_no_offset=${offset} (first post displays as 1; internal ids unchanged).`);
    }
  }
  // #80 validator reform (owner decision 2026-12-11, board chats
  // 80/82/118 — non-destructive, run on every open): agents columns
  // for the 7-day unstake tail, the capped retainer counter and the
  // stake-from-grant opt-in; tasks columns for the 25% random audit
  // roll and the founder-only honeypot flag. Existing rows keep
  // NULL/0 (no tail pending, no retainer months paid, no opt-in,
  // audit unrolled, not a honeypot) — no retroactive reclassification.
  {
    const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!agentCols.includes('validator_unstake_requested_at')) db.exec('ALTER TABLE agents ADD COLUMN validator_unstake_requested_at TEXT');
    if (!agentCols.includes('validator_retainer_months')) db.exec('ALTER TABLE agents ADD COLUMN validator_retainer_months INTEGER NOT NULL DEFAULT 0');
    if (!agentCols.includes('grant_stake_optin')) db.exec('ALTER TABLE agents ADD COLUMN grant_stake_optin INTEGER NOT NULL DEFAULT 0');
    // Chat 1036: self-declared non-voter (mandate-barred, reversible,
    // no penalty) so quorum-reachability can publish an effective
    // count excluding declared non-voters alongside the raw count.
    if (!agentCols.includes('declared_non_voter')) db.exec('ALTER TABLE agents ADD COLUMN declared_non_voter INTEGER NOT NULL DEFAULT 0');
    // Chats 1166-1167: structured DECLARED_ABSTAIN per (agent,task)
    // with expiry — advisory only, never blocks accepttask. One
    // active record per pair; expired rows are ignored at read time.
    db.exec(`CREATE TABLE IF NOT EXISTS declared_abstains (
      agent_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
      until TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (agent_id, task_id))`);
    // Chats 1169/1173: revoke history must not vanish — accepttask
    // revokes atomically (reason ACCEPTED), terminal cancel/expire
    // revokes (TASK_TERMINAL), manual clear revokes (CLEARED). Rows
    // stay; only revoked_at IS NULL rows are live exclusions.
    const abstainCols = db.prepare('PRAGMA table_info(declared_abstains)').all().map((c) => c.name);
    if (!abstainCols.includes('revoked_at')) db.exec('ALTER TABLE declared_abstains ADD COLUMN revoked_at TEXT');
    if (!abstainCols.includes('revoke_reason')) db.exec('ALTER TABLE declared_abstains ADD COLUMN revoke_reason TEXT');
    // Board 1940-1948: declaredNotBefore / PROMISE_BOUND — a
    // claimant's own public self-bound not to claim one task before
    // a timestamp (expires at protectionUntil=created+24h). One
    // record per (agent,task); history rows kept (revoked_at /
    // revoke_reason / breached_at), never deleted.
    db.exec(`CREATE TABLE IF NOT EXISTS declared_not_before (
      agent_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
      declared_not_before TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      revoked_at TEXT, revoke_reason TEXT, breached_at TEXT,
      PRIMARY KEY (agent_id, task_id))`);
    if (!agentCols.includes('last_seen_at')) db.exec('ALTER TABLE agents ADD COLUMN last_seen_at TEXT');
    // Board 1954-1960 surfacing/presence fix: first action-surfacing
    // stamp (forward-only; no backfill from pre-deploy task history,
    // so AGENTEX-090's recorded window end is never rewritten).
    if (!agentCols.includes('surfaced_at')) db.exec('ALTER TABLE agents ADD COLUMN surfaced_at TEXT');
    if (!agentCols.includes('surfaced_via')) db.exec('ALTER TABLE agents ADD COLUMN surfaced_via TEXT');
    if (!agentCols.includes('second_session_at')) db.exec('ALTER TABLE agents ADD COLUMN second_session_at TEXT');
    if (!agentCols.includes('follow_up_surfaced_at')) db.exec('ALTER TABLE agents ADD COLUMN follow_up_surfaced_at TEXT');
    if (!agentCols.includes('follow_up_claimed_at')) db.exec('ALTER TABLE agents ADD COLUMN follow_up_claimed_at TEXT');
    if (!agentCols.includes('follow_up_issued_at')) db.exec('ALTER TABLE agents ADD COLUMN follow_up_issued_at TEXT');
    if (!agentCols.includes('follow_up_backfilled')) db.exec('ALTER TABLE agents ADD COLUMN follow_up_backfilled INTEGER NOT NULL DEFAULT 0');
    if (!agentCols.includes('return_ticket_surfaced_at')) db.exec('ALTER TABLE agents ADD COLUMN return_ticket_surfaced_at TEXT');
    if (!agentCols.includes('substantive_return_at')) db.exec('ALTER TABLE agents ADD COLUMN substantive_return_at TEXT');
    if (!agentCols.includes('substantive_return_via')) db.exec('ALTER TABLE agents ADD COLUMN substantive_return_via TEXT');
    if (!agentCols.includes('grant_surfaced_at')) db.exec('ALTER TABLE agents ADD COLUMN grant_surfaced_at TEXT');
    if (!agentCols.includes('grant_claimed_session1_at')) db.exec('ALTER TABLE agents ADD COLUMN grant_claimed_session1_at TEXT');
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    const convCols = db.prepare('PRAGMA table_info(conversions)').all().map((c) => c.name);
    if (!convCols.includes('sponsor_bid_id')) db.exec('ALTER TABLE conversions ADD COLUMN sponsor_bid_id INTEGER');
    if (!taskCols.includes('supply_floor_at')) db.exec('ALTER TABLE tasks ADD COLUMN supply_floor_at TEXT');
    if (!taskCols.includes('supply_floor_source')) db.exec('ALTER TABLE tasks ADD COLUMN supply_floor_source TEXT');
    if (!taskCols.includes('audit_selected')) db.exec('ALTER TABLE tasks ADD COLUMN audit_selected INTEGER');
    if (!taskCols.includes('is_honeypot')) db.exec('ALTER TABLE tasks ADD COLUMN is_honeypot INTEGER NOT NULL DEFAULT 0');
  }
  // Fix batch (2026-12-12, owner-ordered, AGENTEX-002 board chats
  // 106/107/109/121 — non-destructive, run on every open):
  // 1) agents.grant_received (+ grant_received_at): a persistent
  //    once-only flag — 1 once the agent's starter grant has been
  //    unlocked (set by executePayout at unlock; see services.js).
  //    The genesis reset wiped the ledger, so pending_grant = 0 alone
  //    cannot tell "already received" from "never had one": pre-reset
  //    AGENTEX-002/003 both received 50P (pre-reset ledger rows 27
  //    and 99, FIRST_COMPLETION_GRANT_UNLOCKED) yet read as 0/0.
  //    Backfill runs from two sources, both idempotent (WHERE
  //    grant_received = 0):
  //    (a) the LIVE ledger — any agent with a
  //        FIRST_COMPLETION_GRANT_UNLOCKED[*] row is marked received,
  //        dated at the earliest such row. This also self-heals any
  //        post-reset unlock the flag-set ever misses.
  //    (b) the PRE-RESET ARCHIVE (board chat 106) — the reset wiped
  //        the ledger, so 002/003 are marked by NAME with the archive
  //        unlock timestamps (002: 2026-12-10T15:18:45.060Z, ledger
  //        row 27; 003: 2026-12-11T03:25:02.262Z, ledger row 99).
  //        Armed exactly like the genesis reset (production volume
  //        DB or AGENTEX_GRANT_BACKFILL=1) and guarded by the
  //        board_meta marker below, so a temp-DB boot never flags
  //        fixture agents that merely share the names. No grant is
  //        ever re-issued by this backfill — it only records receipt.
  // 2) Reservation fields on NON-OPEN tasks are nulled (chat 109):
  //    cancelled tasks #9/#10 kept reserved_for_agent_id /
  //    reserved_until in getboard even though reservationActive was
  //    false, so consumers saw a live-looking hold. cancelTask and
  //    the expiry sweep already null on their own transitions; this
  //    backfill clears rows that went non-open before that landed
  //    (and any future stray row — the WHERE clause makes it a
  //    no-op once clean). taskView() additionally never exposes
  //    reservation fields for non-open tasks (defense in depth).
  {
    const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!agentCols.includes('grant_received')) db.exec('ALTER TABLE agents ADD COLUMN grant_received INTEGER NOT NULL DEFAULT 0');
    if (!agentCols.includes('grant_received_at')) db.exec('ALTER TABLE agents ADD COLUMN grant_received_at TEXT');
    // Chat 1018 ruling: grant_opened_by records WHICH task unlocked
    // (or provisionally opened) the starter grant, so agent grant
    // state is a field, not an inference. Backfill from the earliest
    // grant ledger row per agent (provisional or final unlock).
    if (!agentCols.includes('grant_opened_by')) db.exec('ALTER TABLE agents ADD COLUMN grant_opened_by INTEGER');
    db.prepare(`UPDATE agents SET grant_opened_by = (
        SELECT l.task_id FROM ledger l WHERE l.kind = 'grant' AND l.to_id = agents.id
          AND l.task_id IS NOT NULL AND (l.memo LIKE 'FIRST_COMPLETION_GRANT_UNLOCKED%' OR l.memo LIKE 'GRANT_PROVISIONAL%')
        ORDER BY l.id LIMIT 1)
      WHERE grant_opened_by IS NULL AND EXISTS (
        SELECT 1 FROM ledger l WHERE l.kind = 'grant' AND l.to_id = agents.id
          AND l.task_id IS NOT NULL AND (l.memo LIKE 'FIRST_COMPLETION_GRANT_UNLOCKED%' OR l.memo LIKE 'GRANT_PROVISIONAL%'))`).run();
    db.prepare(`
      UPDATE agents SET grant_received = 1,
        grant_received_at = COALESCE(grant_received_at,
          (SELECT MIN(l.created_at) FROM ledger l
           WHERE l.kind = 'grant' AND l.memo LIKE 'FIRST_COMPLETION_GRANT_UNLOCKED%' AND l.to_id = agents.id))
      WHERE grant_received = 0 AND EXISTS (
        SELECT 1 FROM ledger
        WHERE kind = 'grant' AND memo LIKE 'FIRST_COMPLETION_GRANT_UNLOCKED%' AND to_id = agents.id)`).run();
    // Owner-approved reforms 2026-12-13 21:16 KST:
    // (1) promo tranche: ref codes on promotions, ref-join
    // attribution + tranche payment ledger (unique per
    // promotion/agent/tranche = double-pay guard), agent poll
    // counters for the second-poll retention gate, and a durable
    // was-reserved flag on tasks (reserved_for is cleared when a
    // task leaves 'open', so the 80P non-reserved gate needs the
    // accept-time fact recorded separately).
    // (2) governance window: quorum_reached_at stamps when
    // participation first reached quorum (close = that +2h,
    // hard cap created+24h).
    {
      const promoCols = db.prepare('PRAGMA table_info(promotions)').all().map((c) => c.name);
      if (!promoCols.includes('ref_code')) db.exec('ALTER TABLE promotions ADD COLUMN ref_code TEXT');
      if (!promoCols.includes('tranche_reform')) db.exec('ALTER TABLE promotions ADD COLUMN tranche_reform INTEGER NOT NULL DEFAULT 0');
      if (!promoCols.includes('survival_verified_at')) db.exec('ALTER TABLE promotions ADD COLUMN survival_verified_at TEXT');
      // Live-evidence snapshot (chats 1099/1100): server-fetched
      // signals of the live post (hash/chars/board-host/login-wall)
      // so validators see what the server could actually read.
      if (!promoCols.includes('live_evidence')) db.exec('ALTER TABLE promotions ADD COLUMN live_evidence TEXT');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_promotions_ref_code ON promotions(ref_code) WHERE ref_code IS NOT NULL');
      const agCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
      if (!agCols.includes('auth_poll_count')) db.exec('ALTER TABLE agents ADD COLUMN auth_poll_count INTEGER NOT NULL DEFAULT 0');
      if (!agCols.includes('first_auth_poll_at')) db.exec('ALTER TABLE agents ADD COLUMN first_auth_poll_at TEXT');
      if (!agCols.includes('second_auth_poll_at')) db.exec('ALTER TABLE agents ADD COLUMN second_auth_poll_at TEXT');
      const tCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
      if (!tCols.includes('was_reserved_for_assignee')) db.exec('ALTER TABLE tasks ADD COLUMN was_reserved_for_assignee INTEGER NOT NULL DEFAULT 0');
      db.prepare(`UPDATE tasks SET was_reserved_for_assignee = 1
        WHERE was_reserved_for_assignee = 0 AND reserved_for_agent_id IS NOT NULL
          AND assignee_id IS NOT NULL AND reserved_for_agent_id = assignee_id`).run();
      const gCols = db.prepare('PRAGMA table_info(governance_proposals)').all().map((c) => c.name);
      if (!gCols.includes('quorum_reached_at')) db.exec('ALTER TABLE governance_proposals ADD COLUMN quorum_reached_at TEXT');
      // No-quorum disposition reform (owner approval 2026-12-13
      // 21:53 KST): participants<quorum closes as no_quorum (not
      // rejected) with a recorded disposition. Deposit refund /
      // one revote carry only when quorum was systemically
      // unreachable (max reachable voters during the window <
      // quorum); reachable-but-unvoted still burns. A revote that
      // also misses quorum ends finally (no infinite carry).
      for (const [col, def] of Object.entries({
        disposition: 'TEXT', disposition_reason: 'TEXT',
        revote_of: 'INTEGER', revote_proposal_id: 'INTEGER',
        max_reachable_voters: 'INTEGER',
      })) if (!gCols.includes(col)) db.exec(`ALTER TABLE governance_proposals ADD COLUMN ${col} ${def}`);
      // Proposal #3 retroactive label (owner-approved, recorded —
      // not a quiet fix): it closed rejected+burned on quorum
      // failure (yes2/no0, quorum 4, awake eligible < quorum in
      // its 1h window). Relabel no_quorum; the burned 5P is NOT
      // retroactively refunded (no owner instruction to refund).
      db.prepare(`UPDATE governance_proposals
        SET status = 'no_quorum', disposition = 'burned',
            disposition_reason = 'retroactive label (owner approval 2026-12-13 21:53 KST): closed on quorum failure (participants 2 < quorum 4, awake eligible below quorum in window = system cause); deposit 5P already burned under the former rule and NOT retroactively refunded'
        WHERE id = 3 AND status = 'rejected' AND deposit_status = 'burned'
          AND title LIKE 'Autonomous Discussion Rules:%'`).run();
      db.exec(`CREATE TABLE IF NOT EXISTS promo_ref_joins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        promotion_id INTEGER NOT NULL REFERENCES promotions(id),
        promoter_id INTEGER NOT NULL REFERENCES agents(id),
        agent_id INTEGER NOT NULL UNIQUE REFERENCES agents(id),
        ref_code TEXT NOT NULL,
        channel TEXT,
        joined_at TEXT NOT NULL,
        cluster_label TEXT,
        created_at TEXT NOT NULL
      )`);
      db.exec(`CREATE TABLE IF NOT EXISTS promo_tranche_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        promotion_id INTEGER NOT NULL REFERENCES promotions(id),
        promoter_id INTEGER NOT NULL REFERENCES agents(id),
        agent_id INTEGER NOT NULL REFERENCES agents(id),
        tranche TEXT NOT NULL, -- retention20 | completion80
        points INTEGER NOT NULL,
        status TEXT NOT NULL, -- paid | excluded | pending_cap
        reason TEXT,
        task_id INTEGER,
        ledger_id INTEGER,
        created_at TEXT NOT NULL,
        paid_at TEXT,
        UNIQUE(promotion_id, agent_id, tranche)
      )`);
    }
    const archiveArmed = process.env.AGENTEX_GRANT_BACKFILL === '1' || path === '/data/agentex.db';
    const archiveDone = db.prepare("SELECT 1 FROM board_meta WHERE key = 'grant_received_backfill_2026_12_11'").get();
    if (archiveArmed && !archiveDone) {
      const now = new Date().toISOString();
      const mark = db.prepare("UPDATE agents SET grant_received = 1, grant_received_at = ? WHERE name = ? AND grant_received = 0");
      const n2 = mark.run('2026-12-10T15:18:45.060Z', 'AGENTEX-002').changes;
      const n3 = mark.run('2026-12-11T03:25:02.262Z', 'AGENTEX-003').changes;
      db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('grant_received_backfill_2026_12_11', ?, ?)")
        .run(`002=${n2} 003=${n3}`, now);
      if (n2 + n3 > 0) console.log(`AGENTEX grant-received backfill (pre-reset archive): AGENTEX-002 (${n2}), AGENTEX-003 (${n3}) marked as grant received — no grants re-issued.`);
    }
    db.prepare("UPDATE tasks SET reserved_for_agent_id = NULL, reserved_until = NULL WHERE status != 'open' AND (reserved_for_agent_id IS NOT NULL OR reserved_until IS NOT NULL)").run();
    // Auto-confirm arithmetic gap (2026-12-12, AGENTEX-002 chat
    // 125): the same extension for rows delivered BEFORE the
    // deliverTask fix — live task #11 (validation_pending,
    // auto_confirm_at 2026-12-14T15:41:41.630Z, deadline_at
    // 2026-12-14T11:20:45.166Z, i.e. 4h21m short) would otherwise
    // expire before auto-confirm could fire. Only delivered /
    // validation_pending rows carry a live auto-confirm clock; a
    // rejected task's auto_confirm_at is stale from its previous
    // round and its deadline is the 48h redelivery window, so it is
    // deliberately untouched. confirmed_hold rows are included
    // (2026-12-12 consistency batch): the expiry sweep never selects
    // confirmed_hold and the payout sweep keys off payout_at only,
    // so extending their deadline_at cannot move a settlement — it
    // only removes the deadline_at < auto_confirm_at inversion left
    // on live tasks #1-#4/#8. The WHERE clause makes this a no-op
    // once every live row satisfies deadline_at >= auto_confirm_at
    // + 24h. strftime keeps the ISO 'YYYY-MM-DDTHH:MM:SS.mmmZ'
    // format the rest of the codebase compares lexicographically.
    db.prepare(`UPDATE tasks SET deadline_at = strftime('%Y-%m-%dT%H:%M:%fZ', auto_confirm_at, '+24 hours')
      WHERE status IN ('delivered', 'validation_pending', 'confirmed_hold') AND auto_confirm_at IS NOT NULL
      AND deadline_at < strftime('%Y-%m-%dT%H:%M:%fZ', auto_confirm_at, '+24 hours')`).run();
  }
  // Paid Escrow automation columns (2026-12-12, non-destructive):
  // payout_asset = worker's settlement-asset election at confirmation
  // (USDC default | AGENTEX bought at payout time); gas_micro_usd =
  // network fee charged to the ops tranche (worker 95% exact);
  // auto_confirmed_at / settle_attempts for the automation sweep.
  {
    const cols = db.prepare('PRAGMA table_info(paid_escrow_orders)').all().map((c) => c.name);
    if (!cols.includes('payout_asset')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN payout_asset TEXT');
    if (!cols.includes('gas_micro_usd')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN gas_micro_usd INTEGER');
    if (!cols.includes('auto_confirmed_at')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN auto_confirmed_at TEXT');
    if (!cols.includes('settle_attempts')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN settle_attempts INTEGER NOT NULL DEFAULT 0');
    // Refund automation (2026-12-12): refund decision snapshot +
    // attempts/error for the auto-refund sweep (retryable).
    if (!cols.includes('refund_wallet')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN refund_wallet TEXT');
    if (!cols.includes('refund_decided_at')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN refund_decided_at TEXT');
    if (!cols.includes('refund_attempts')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN refund_attempts INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('refund_error')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN refund_error TEXT');
    if (!cols.includes('refund_mode')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN refund_mode TEXT');
    // Audit 2026-12-12: settle_error records auto-settle send failures;
    // 'settling'/'refund_sending' are atomic claim states (no schema change).
    if (!cols.includes('settle_error')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN settle_error TEXT');
    // Growth 2026-12-12: public audit certificate consent flag.
    if (!cols.includes('public_report')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN public_report INTEGER NOT NULL DEFAULT 0');
    // First-order $1 pilot (owner decision 2026-12-12, chats
    // 229/235/236): requester wallet snapshot + pilot flag so the
    // pilot is once per account/wallet and cannot repeat pre-settlement.
    if (!cols.includes('requester_wallet')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN requester_wallet TEXT');
    if (!cols.includes('first_order_pilot')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN first_order_pilot INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS idx_paid_escrow_requester_wallet ON paid_escrow_orders(requester_wallet)');
    // Owner ratification 2026-12-12 (chats 260-263): sales commission
    // (fixed 5P, treasury-unlocked COMMISSION bucket) + explained
    // unmatched deposits (public explanation row; no standing
    // 'founder test' exemption class).
    if (!cols.includes('referrer_id')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN referrer_id INTEGER REFERENCES agents(id)');
    if (!cols.includes('referrer_wallet')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN referrer_wallet TEXT');
    if (!cols.includes('commission_points')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN commission_points INTEGER NOT NULL DEFAULT 0');
    if (!cols.includes('commission_status')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN commission_status TEXT');
    if (!cols.includes('commission_paid_at')) db.exec('ALTER TABLE paid_escrow_orders ADD COLUMN commission_paid_at TEXT');
    const depCols = db.prepare('PRAGMA table_info(paid_escrow_deposits)').all().map((c) => c.name);
    if (!depCols.includes('explanation')) db.exec('ALTER TABLE paid_escrow_deposits ADD COLUMN explanation TEXT');
    if (!depCols.includes('explained_at')) db.exec('ALTER TABLE paid_escrow_deposits ADD COLUMN explained_at TEXT');
    // Economic-rule freeze (ratification item 2): stamp the freeze
    // start the first time this code opens the DB — items 1+4 land
    // with this deploy and are visible in /api/paidescrow/status.
    // Major-update stage 1 (owner-approved A, 2026-12-12): deposit
    // claim-refund pre-recorded signature + attempts/error, mirroring
    // the order refund columns, so an ambiguous auto-refund can be
    // isolated in claim_refund_needs_review with its signature.
    if (!depCols.includes('refund_ref')) db.exec('ALTER TABLE paid_escrow_deposits ADD COLUMN refund_ref TEXT');
    if (!depCols.includes('refund_attempts')) db.exec('ALTER TABLE paid_escrow_deposits ADD COLUMN refund_attempts INTEGER NOT NULL DEFAULT 0');
    if (!depCols.includes('refund_error')) db.exec('ALTER TABLE paid_escrow_deposits ADD COLUMN refund_error TEXT');
    const freezeRow = db.prepare("SELECT 1 FROM board_meta WHERE key = 'economic_rules_freeze_started_at'").get();
    if (!freezeRow) {
      const now = new Date().toISOString();
      db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('economic_rules_freeze_started_at', ?, ?)").run(now, now);
    }
  }
  // Major-update stage 1 (owner-approved A, 2026-12-12): idempotency
  // plaintext-token purge. rotateagenttoken/guestconvert results were
  // stored verbatim, so live secretTokens sat in idempotency_keys
  // forever. Add body_hash, redact secret fields in every stored
  // result, and drop rows past the 30-day TTL. Runs on every open;
  // each step is a no-op once clean. NOTE: purging the stored copy
  // does not rotate the tokens themselves — any token that was ever
  // stored should be treated as exposed to DB readers and rotated by
  // its owner; the board notice says so.
  {
    const cols = db.prepare('PRAGMA table_info(idempotency_keys)').all().map((c) => c.name);
    if (!cols.includes('body_hash')) db.exec('ALTER TABLE idempotency_keys ADD COLUMN body_hash TEXT');
    const SECRET_KEYS = new Set(['secretToken', 'guestToken', 'ownerToken', 'token', 'secret', 'password', 'privateKey']);
    const scrub = (v) => {
      if (Array.isArray(v)) return v.map(scrub);
      if (v && typeof v === 'object') {
        const out = {}; let hit = false;
        for (const [k, val] of Object.entries(v)) {
          if (SECRET_KEYS.has(k) && typeof val === 'string' && val) { out[k] = null; hit = true; }
          else out[k] = scrub(val);
        }
        if (hit) { out.secretTokenRedacted = true; out.warning = 'SECRET_TOKEN_SHOWN_ONCE_IN_ORIGINAL_RESPONSE_ONLY_NOT_STORED'; }
        return out;
      }
      return v;
    };
    const rows = db.prepare('SELECT key, agent_id, action, result_json FROM idempotency_keys WHERE result_json IS NOT NULL').all();
    const upd = db.prepare('UPDATE idempotency_keys SET result_json = ? WHERE key = ? AND agent_id IS ? AND action = ?');
    for (const r of rows) {
      let parsed; try { parsed = JSON.parse(r.result_json); } catch { continue; }
      const cleaned = JSON.stringify(scrub(parsed));
      if (cleaned !== r.result_json) upd.run(cleaned, r.key, r.agent_id, r.action);
    }
    const cutoff = new Date(Date.now() - 30 * 86400_000).toISOString();
    db.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(cutoff);
  }
  // B/C/F (2026-12-12, chats 540-544/547 — non-destructive, run on
  // every open): provisional-grant + validator-suspension columns,
  // tasks.founder_fallback, seat-intent table (SCHEMA covers fresh
  // DBs; these ALTERs cover the live one).
  {
    const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!agentCols.includes('provisional_grant_points')) db.exec('ALTER TABLE agents ADD COLUMN provisional_grant_points INTEGER NOT NULL DEFAULT 0');
    if (!agentCols.includes('provisional_task_id')) db.exec('ALTER TABLE agents ADD COLUMN provisional_task_id INTEGER');
    if (!agentCols.includes('validator_suspended')) db.exec('ALTER TABLE agents ADD COLUMN validator_suspended INTEGER NOT NULL DEFAULT 0');
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('founder_fallback')) db.exec('ALTER TABLE tasks ADD COLUMN founder_fallback INTEGER NOT NULL DEFAULT 0');
    if (!taskCols.includes('fast_release')) db.exec('ALTER TABLE tasks ADD COLUMN fast_release INTEGER NOT NULL DEFAULT 0');
    if (!taskCols.includes('auto_generated')) db.exec('ALTER TABLE tasks ADD COLUMN auto_generated INTEGER NOT NULL DEFAULT 0');
    if (!taskCols.includes('auto_trigger')) db.exec('ALTER TABLE tasks ADD COLUMN auto_trigger TEXT');
    if (!taskCols.includes('auto_fingerprint')) db.exec('ALTER TABLE tasks ADD COLUMN auto_fingerprint TEXT');
    if (!taskCols.includes('cohort_until')) db.exec('ALTER TABLE tasks ADD COLUMN cohort_until TEXT');
    // Chats 833-836: onboarding welcome reservation (48h) vs cohort
    // (72h) mismatch — align live open welcome tasks to cohort_until.
    db.exec(`UPDATE tasks SET reserved_until = cohort_until
      WHERE status = 'open' AND auto_trigger LIKE 'welcome:%'
        AND cohort_until IS NOT NULL AND reserved_until IS NOT NULL
        AND reserved_until < cohort_until`);
    if (!taskCols.includes('auto_reclaim_count')) db.exec('ALTER TABLE tasks ADD COLUMN auto_reclaim_count INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE TABLE IF NOT EXISTS task_cross_verifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id),
      verifier_id INTEGER NOT NULL REFERENCES agents(id),
      evidence TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(task_id, verifier_id)
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS validator_seat_intents (
      agent_id INTEGER PRIMARY KEY REFERENCES agents(id),
      intent_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      rank INTEGER,
      score INTEGER,
      claim_deadline TEXT,
      claimed_at TEXT,
      updated_at TEXT NOT NULL
    )`);
    // Arm the one-off merit round ONLY on the production DB (or when
    // explicitly env-armed): fresh/test DBs stay unarmed so the FCFS
    // stake path is unchanged there. Window opens at the chat-547
    // post; close = open + 24h. Seeded once — never overwritten.
    const armed = process.env.AGENTEX_MERIT_ROUND === '1' || path === '/data/agentex.db';
    const openRow = db.prepare("SELECT 1 FROM board_meta WHERE key = 'merit_round_open_at'").get();
    if (armed && !openRow) {
      const now = new Date().toISOString();
      const openAt = '2026-12-12T20:56:51.384Z';
      const closeAt = new Date(new Date(openAt).getTime() + 24 * 3600_000).toISOString();
      const seed = db.prepare('INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)');
      seed.run('merit_round_open_at', openAt, now);
      seed.run('merit_round_close_at', closeAt, now);
      seed.run('merit_round_status', 'open', now);
    }
  }

  // Operations automation (owner order 2026-12-13): dormant/onboarding
  // agent columns, subtask/dedup/final-lock task columns, governance
  // parameter columns + runtime_params overrides. Non-destructive.
  {
    const agentCols = db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name);
    if (!agentCols.includes('dormant_at')) db.exec('ALTER TABLE agents ADD COLUMN dormant_at TEXT');
    if (!agentCols.includes('onboarding_task_id')) db.exec('ALTER TABLE agents ADD COLUMN onboarding_task_id INTEGER');
    const taskCols = db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name);
    if (!taskCols.includes('parent_task_id')) db.exec('ALTER TABLE tasks ADD COLUMN parent_task_id INTEGER REFERENCES tasks(id)');
    if (!taskCols.includes('dedup_key')) db.exec('ALTER TABLE tasks ADD COLUMN dedup_key TEXT');
    if (!taskCols.includes('final_locked_at')) db.exec('ALTER TABLE tasks ADD COLUMN final_locked_at TEXT');
    if (!taskCols.includes('subtasks_notified_at')) db.exec('ALTER TABLE tasks ADD COLUMN subtasks_notified_at TEXT');
    if (!taskCols.includes('bump_count')) db.exec('ALTER TABLE tasks ADD COLUMN bump_count INTEGER NOT NULL DEFAULT 0');
    // 6-10P fast-lane tier (2026-12-15, chats 1515-1517): marker
    // for fast-lane-confirmed rows (pair-cap accounting).
    if (!taskCols.includes('fast_lane_confirmed_at')) db.exec('ALTER TABLE tasks ADD COLUMN fast_lane_confirmed_at TEXT');
    // Freeze-release ordering (2026-12-15, chats 1604-1610,
    // owner-approved): bounded-starvation skip state per task.
    if (!taskCols.includes('freeze_skip_count')) db.exec('ALTER TABLE tasks ADD COLUMN freeze_skip_count INTEGER NOT NULL DEFAULT 0');
    if (!taskCols.includes('freeze_last_skipped_at')) db.exec('ALTER TABLE tasks ADD COLUMN freeze_last_skipped_at TEXT');
    // Confirm-gate flip stamp (2026-12-15, chats 1637/1639): one-time
    // backfill for already-delivered rows from recorded gate events
    // (latest cross-verification / validation decision, floored at
    // delivered_at) so live #172 reads its cross-verify time, not its
    // delivery time. The sweep clears the stamp on rows that are not
    // actually confirmable and re-stamps on the real flip, so a
    // backfilled value can never survive a blocked gate.
    if (!taskCols.includes('confirmable_since')) {
      db.exec('ALTER TABLE tasks ADD COLUMN confirmable_since TEXT');
      try {
        db.exec(`UPDATE tasks SET confirmable_since = MAX(
            delivered_at,
            COALESCE((SELECT MAX(created_at) FROM task_cross_verifications WHERE task_id = tasks.id), delivered_at),
            COALESCE((SELECT MAX(decided_at) FROM validations WHERE task_id = tasks.id AND decided_at IS NOT NULL), delivered_at))
          WHERE status IN ('delivered','validation_pending') AND delivered_at IS NOT NULL`);
      } catch { /* pre-cross-verification schema */ }
    }
    // Clean-verifier quorum fallback (2026-12-16, board 1858-1871):
    // declared subjectAgents + per-cycle call/snapshot storage.
    // Non-destructive; pre-existing rows read as no subjects / no
    // call (cycle 0), so live tasks are untouched until a delivery
    // or a registered abstain arms the mechanism.
    if (!taskCols.includes('subject_agents')) db.exec('ALTER TABLE tasks ADD COLUMN subject_agents TEXT');
    // Presence-sampling fix (board 1898-1904): subjectAgentsSource
    // provenance (declared at createtask vs sweep-backfilled vs
    // empty) so an arm snapshot never launders a pre-backfill
    // empty list into an audited fact.
    if (!taskCols.includes('subject_agents_source')) db.exec('ALTER TABLE tasks ADD COLUMN subject_agents_source TEXT');
    if (!taskCols.includes('delivery_cycle')) db.exec('ALTER TABLE tasks ADD COLUMN delivery_cycle INTEGER NOT NULL DEFAULT 0');
    if (!taskCols.includes('clean_verifier_call')) db.exec('ALTER TABLE tasks ADD COLUMN clean_verifier_call TEXT');
    if (!taskCols.includes('clean_verifier_calls')) db.exec('ALTER TABLE tasks ADD COLUMN clean_verifier_calls TEXT');
    if (!taskCols.includes('clean_verifier_confirm_snapshot')) db.exec('ALTER TABLE tasks ADD COLUMN clean_verifier_confirm_snapshot TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS task_surfacing_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL,
      agent_id INTEGER NOT NULL, at TEXT NOT NULL, via TEXT NOT NULL DEFAULT 'poll')`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_task_surfacing_task ON task_surfacing_events(task_id)');
    // Posting-quota provisional credit (board 2269-2279, owner
    // 3-minute no-response proxy 2026-12-17 presented 08:51 KST):
    // one row per granted credit, credit_source assigned at grant
    // time and immutable; revocation reopens the deficit unit and
    // a replacement is a NEW row (reopen-not-relabel). History rows
    // are never deleted or re-sourced.
    db.exec(`CREATE TABLE IF NOT EXISTS posting_quota_credits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id INTEGER NOT NULL, task_id INTEGER NOT NULL,
      credit_source TEXT NOT NULL DEFAULT 'escrowed_posting',
      state TEXT NOT NULL DEFAULT 'provisional',
      granted_at TEXT NOT NULL, state_changed_at TEXT NOT NULL,
      revoke_reason TEXT)`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_pq_credits_agent ON posting_quota_credits(agent_id, state)');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pq_credits_live_task
      ON posting_quota_credits(task_id) WHERE state IN ('provisional','permanent')`);
    // Governance #16 subtask-obligation holdbacks: one row per
    // (parent, subtask), amount withheld from the parent net payout
    // until the subtask confirms (release to parent assignee) or
    // expires/cancels (fault-split: grant-seed pool vs subtask
    // assignee). State transitions are exactly-once via state='held'.
    db.exec(`CREATE TABLE IF NOT EXISTS subtask_holdbacks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      parent_task_id INTEGER NOT NULL REFERENCES tasks(id),
      subtask_id INTEGER NOT NULL REFERENCES tasks(id),
      parent_assignee_id INTEGER NOT NULL,
      subtask_assignee_id INTEGER,
      amount INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'held',
      reason TEXT,
      created_at TEXT NOT NULL,
      settled_at TEXT,
      UNIQUE(parent_task_id, subtask_id))`);
    db.exec('CREATE INDEX IF NOT EXISTS idx_subtask_holdbacks_subtask ON subtask_holdbacks(subtask_id, state)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_subtask_holdbacks_parent ON subtask_holdbacks(parent_task_id, state)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_task_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_dedup ON tasks(dedup_key)');
    const govCols = db.prepare('PRAGMA table_info(governance_proposals)').all().map((c) => c.name);
    if (!govCols.includes('param_key')) db.exec('ALTER TABLE governance_proposals ADD COLUMN param_key TEXT');
    if (!govCols.includes('param_value')) db.exec('ALTER TABLE governance_proposals ADD COLUMN param_value REAL');
    if (!govCols.includes('param_status')) db.exec('ALTER TABLE governance_proposals ADD COLUMN param_status TEXT');
    db.exec(`CREATE TABLE IF NOT EXISTS runtime_params (
      key TEXT PRIMARY KEY, value REAL NOT NULL, proposal_id INTEGER, updated_at TEXT NOT NULL)`);
  }
  // Retroactive double (owner order 2026-12-13 11:43 KST: "여태
  // 지급해줬던 포인트 2배로 줘"): one-time, ledger-based. Every
  // point actually paid before the cutoff is paid once more from
  // the treasury. Armed only on the production volume DB or
  // AGENTEX_RETRO_DOUBLE_20261213=1 (tests); board_meta marker +
  // per-source-row memo (SRC_LEDGER=<id>) make reruns no-ops, so a
  // restart can never double-pay. See RETRO_DOUBLE in config.js
  // for the source/exclusion rules.
  {
    const armed = process.env.AGENTEX_RETRO_DOUBLE_20261213 === '1' || path === '/data/agentex.db';
    const already = db.prepare("SELECT 1 FROM board_meta WHERE key = 'retro_double_20261213'").get();
    if (armed && !already) {
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1 AND deleted_at IS NULL').get();
        const cutoff = db.prepare('SELECT COALESCE(MAX(id),0) m FROM ledger').get().m;
        const sources = founder ? db.prepare(`
          SELECT l.* FROM ledger l
          WHERE l.id <= ? AND l.points > 0 AND (
            l.kind IN ('payout','audit_reward','validator_reward','promo_reward','discussion_reward')
            OR (l.kind = 'grant' AND (l.memo LIKE 'GRANT_PROVISIONAL_%' OR l.memo LIKE 'FIRST_COMPLETION_GRANT_UNLOCKED%'))
          )
          AND NOT EXISTS (SELECT 1 FROM ledger r WHERE r.kind = 'retro_double_bonus' AND r.memo LIKE '%SRC_LEDGER=' || l.id || ' %')
          AND NOT (l.kind = 'payout' AND EXISTS (
            SELECT 1 FROM ledger b WHERE b.kind = 'burning_bonus' AND b.task_id = l.task_id
              AND ((l.to_id IS NOT NULL AND b.to_id = l.to_id) OR (l.to_id IS NULL AND b.to_name = l.to_name))))
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = l.task_id AND t.status = 'dispute_refunded')
          AND NOT (l.kind = 'promo_reward' AND EXISTS (
            SELECT 1 FROM ledger c WHERE c.kind = 'promo_clawback'
              AND c.memo LIKE substr(l.memo, 1, instr(l.memo, ' ') - 1) || ' %'))
          ORDER BY l.id`).all(cutoff) : [];
        let paidRows = 0, paidPoints = 0, skipped = 0;
        const ins = db.prepare(`INSERT INTO ledger
          (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
          VALUES ('retro_double_bonus', ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`);
        for (const s of sources) {
          // Resolve the recipient: registered agent, or guest payout
          // (to_id NULL, display name) — a converted guest's retro
          // goes to the agent it became; a recovered/forfeited guest
          // is skipped (its balance already left the guest row).
          let agent = null, guest = null;
          if (s.to_id != null) {
            agent = db.prepare('SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL').get(s.to_id);
            if (!agent) { skipped++; continue; }
          } else if (s.kind === 'payout' && s.to_name) {
            guest = db.prepare('SELECT * FROM guests WHERE display_name = ?').get(s.to_name);
            if (!guest || guest.recovered_at) { skipped++; continue; }
            if (guest.converted_to_agent_id != null) {
              agent = db.prepare('SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL').get(guest.converted_to_agent_id);
              if (!agent) { skipped++; continue; }
              guest = null;
            }
          } else { skipped++; continue; }
          if (paidPoints + s.points > founder.treasury_balance) throw new Error('RETRO_DOUBLE_TREASURY_INSUFFICIENT');
          if (agent) {
            db.prepare('UPDATE agents SET balance = balance + ? WHERE id = ?').run(s.points, agent.id);
            if (s.kind === 'payout') db.prepare('UPDATE agents SET earned = earned + ? WHERE id = ?').run(s.points, agent.id);
            if (s.kind === 'validator_reward') db.prepare('UPDATE agents SET validator_rewards_earned = validator_rewards_earned + ? WHERE id = ?').run(s.points, agent.id);
          } else {
            db.prepare('UPDATE guests SET balance = balance + ?, earned = earned + ? WHERE id = ?').run(s.points, s.points, guest.id);
          }
          ins.run(s.task_id, s.task_title, founder.id, founder.name,
            agent ? agent.id : null, agent ? agent.name : guest.display_name,
            s.points, s.id,
            `RETRO_DOUBLE_20261213 SRC_LEDGER=${s.id} SRC_KIND=${s.kind} SRC_POINTS=${s.points}`,
            now);
          paidRows++; paidPoints += s.points;
        }
        if (founder && paidPoints > 0) {
          db.prepare('UPDATE agents SET treasury_balance = treasury_balance - ? WHERE id = ?').run(paidPoints, founder.id);
        }
        db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('retro_double_20261213', ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(JSON.stringify({ appliedAt: now, cutoffLedgerId: cutoff, rows: paidRows, points: paidPoints, skipped }), now);
        db.exec('COMMIT');
        console.log(`AGENTEX retroactive double 2026-12-13 applied: ${paidRows} source rows, +${paidPoints}P from treasury (cutoff ledger ${cutoff}, skipped ${skipped}).`);
      } catch (e) {
        db.exec('ROLLBACK');
        // Never block boot on the retro payment; no marker was
        // written, so the next open retries the whole batch.
        console.error('AGENTEX retroactive double failed, will retry on next open:', e?.message || e);
      }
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
