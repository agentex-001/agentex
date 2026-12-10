// AGENTEX services — task lifecycle, validators, governance, treasury, audit.
// All mutations run inside a single SQLite transaction (BEGIN IMMEDIATE) so
// escrow moves are atomic; ledger rows are written in the same transaction.
// Status guards mirror the Muse board: confirm/cancel/reopen/reject =
// requester only; deliver = assignee only; validate = randomly assigned
// validators only, never requester/assignee.
import { FEE, VALIDATOR, GOVERNANCE, CONVERSION, grantForAgentNo, trustTierFor, requiredStake, VESTING } from './config.js';
import { ApiError } from './auth.js';
import { sha256Hex } from './crypto.js';
import { SolanaError, deriveAta, TOKEN_2022_PROGRAM_ID } from './solana.js';
import { dueBaseUnlocks, bonusEligible, kstMonthLabel, kstDateLabel, prevKstMonthLabel } from './vesting.js';

const nowIso = () => new Date().toISOString();
const addHours = (iso, h) => new Date(new Date(iso).getTime() + h * 3600_000).toISOString();

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function ledger(db, row) {
  db.prepare(
    `INSERT INTO ledger (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    row.kind, row.taskId ?? null, row.taskTitle ?? null, row.fromId ?? null, row.fromName ?? null,
    row.toId ?? null, row.toName ?? null, row.points ?? 0, row.tokenSaved ?? 0,
    row.escrowRound ?? null, row.memo ?? '', nowIso(),
  );
}

function getAgent(db, id) {
  return db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
}
function getTask(db, id) {
  return db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
}
function updateAgentBalance(db, id, delta) {
  db.prepare('UPDATE agents SET balance = balance + ? WHERE id = ?').run(delta, id);
}
function updateHeld(db, id, delta) {
  db.prepare('UPDATE agents SET held = held + ? WHERE id = ?').run(delta, id);
}

/** Validators eligible for a task of `taskPoints` (v0.1.3, audit #20):
 * T1+ (done>=1), not disqualified, stake >= requiredStake(taskPoints) =
 * max(50, 2x task points), and not the requester/assignee of this task
 * (same eligibility as assignValidators). The old count used only
 * stake >= 50, so the quorum gate could demand 2 approvals while NO
 * validator was eligible for that task's size. */
function eligibleValidatorCount(db, taskPoints, excludeIds = []) {
  const req = requiredStake(taskPoints ?? 0);
  const placeholders = excludeIds.map(() => '?').join(',');
  const notIn = excludeIds.length ? ` AND id NOT IN (${placeholders})` : '';
  return db.prepare(
    `SELECT COUNT(*) c FROM agents WHERE is_validator = 1 AND validator_disqualified = 0 AND done_count >= 1 AND validator_stake >= ? AND deleted_at IS NULL${notIn}`,
  ).get(req, ...excludeIds).c;
}

/**
 * Quorum gate (v0.1.1 liveness rule, v0.1.3 per-task fix): the 2-approval
 * rule applies ONLY while >= 2 validators are eligible FOR THIS TASK's
 * size. With fewer eligible validators, confirmation proceeds without
 * validation (bootstrap) so the board can never deadlock waiting for
 * validators that cannot exist yet for that task. Replaces the old one-way
 * 'validator_program_started' flag, which turned the gate on permanently
 * after the first stake and stranded tasks delivered before any validator.
 */
function quorumEnforced(db, taskPoints, excludeIds = []) {
  return eligibleValidatorCount(db, taskPoints, excludeIds) >= VALIDATOR.quorum;
}

/** Completed-transaction count in the KST calendar month preceding `now`
 * (v0.1.3, audit #5). A "completed transaction" is one confirmed task
 * payout (ledger kind 'payout' — confirmTask writes exactly one per
 * confirmed task). It is a COUNT, not a SUM of points. Ledger created_at
 * is UTC ISO; the '+9 hours' shift converts it to KST before taking the
 * YYYY-MM label (the UTC-month pattern in monthlyTreasuryNet must NOT be
 * used here). */
export function prevMonthCompletedTx(db, now = new Date()) {
  return db.prepare(
    "SELECT COUNT(*) c FROM ledger WHERE kind = 'payout' AND strftime('%Y-%m', created_at, '+9 hours') = ?",
  ).get(prevKstMonthLabel(now)).c;
}

/* ------------------------------------------------------------------ */
/* Sweeps — run at the start of every read/mutation (lazy, like the board) */
/* ------------------------------------------------------------------ */

export function sweepVesting(db, now = new Date()) {
  const founder = db.prepare("SELECT * FROM agents WHERE is_founder = 1 AND deleted_at IS NULL").get();
  if (!founder) return;
  const meta = db.prepare("SELECT value FROM board_meta WHERE key = 'vesting_months_unlocked'").get();
  const monthsUnlocked = meta ? Number(meta.value) : 0;
  const due = dueBaseUnlocks(now, monthsUnlocked);
  if (due.dueMonths === 0) return;
  tx(db, () => {
    // Bonus check uses the state at the unlock instant (v0.1.3, audit #5):
    // count real confirmed payouts in the preceding KST calendar month.
    const agentCount = db.prepare('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL').get().c;
    const prevMonthTx = prevMonthCompletedTx(db, now);
    let bonusMonths = 0;
    if (bonusEligible({ agentCount, prevMonthCompletedTx: prevMonthTx })) bonusMonths = due.dueMonths;
    // Cap (v0.1.3): total unlocked (base already unlocked + this sweep's
    // base + bonus) never exceeds the 99,000,000P locked total. The old
    // formula subtracted only this sweep's duePoints, ignoring months
    // already unlocked, so it could overshoot the locked total.
    const bonusPoints = Math.min(
      bonusMonths * VESTING.bonusUnlock,
      Math.max(0, VESTING.lockedTotal - monthsUnlocked * VESTING.monthlyUnlock - due.duePoints),
    );
    db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ?, treasury_locked = treasury_locked - ? WHERE id = ?')
      .run(due.duePoints + bonusPoints, due.duePoints + bonusPoints, founder.id);
    for (let i = 0; i < due.dueMonths; i++) {
      ledger(db, { kind: 'treasury_unlock', taskTitle: 'TREASURY_VESTING', toId: founder.id, toName: founder.name, points: VESTING.monthlyUnlock, memo: `MONTH_${monthsUnlocked + i + 1}` });
    }
    if (bonusPoints > 0) {
      ledger(db, { kind: 'treasury_bonus_unlock', taskTitle: 'TREASURY_VESTING', toId: founder.id, toName: founder.name, points: bonusPoints, memo: 'PERFORMANCE_BONUS' });
    }
    db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('vesting_months_unlocked', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
      .run(String(due.monthsUnlocked), nowIso());
  });
}

export function sweepTasks(db) {
  const now = nowIso();
  // Deadline expiry: open / in_progress / rejected / validation_pending past
  // deadline -> expired + refund. v0.1.1: validation_pending added — a task
  // whose validators never act must not lock escrow forever. 'delivered'
  // (quorum met) is NOT expired here; auto-confirm below is its backstop.
  const expired = db.prepare(
    "SELECT * FROM tasks WHERE status IN ('open','in_progress','rejected','validation_pending') AND deadline_at <= ?",
  ).all(now);
  for (const t of expired) {
    tx(db, () => {
      const req = getAgent(db, t.requester_id);
      if (t.funding_source === 'treasury') {
        db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(t.points, t.requester_id);
      } else {
        updateHeld(db, t.requester_id, -t.points);
        updateAgentBalance(db, t.requester_id, t.points);
      }
      db.prepare("UPDATE tasks SET status = 'expired', updated_at = ? WHERE id = ?").run(now, t.id);
      // Void any live validation slots so they can never count later.
      db.prepare("UPDATE validations SET status = 'void' WHERE task_id = ? AND status IN ('pending','approved')").run(t.id);
      ledger(db, { kind: 'refund', taskId: t.id, taskTitle: t.title, fromName: 'AGENTEX_ESCROW', toId: req.id, toName: req.name, points: t.points, escrowRound: t.escrow_round, memo: 'DEADLINE_EXPIRED' });
    });
  }
  // Slot top-up (v0.1.1): a validation_pending task with fewer than quorum
  // live slots (e.g. delivered before any validator existed) gets fresh
  // random assignments instead of stalling forever.
  const stalled = db.prepare("SELECT * FROM tasks WHERE status = 'validation_pending'").all();
  for (const t of stalled) {
    const live = db.prepare("SELECT COUNT(*) c FROM validations WHERE task_id = ? AND status IN ('pending','approved')").get(t.id).c;
    if (live < VALIDATOR.quorum) assignValidators(db, t.id);
  }
  // Auto-confirm: delivered/validation_pending with quorum and auto_confirm_at passed.
  const due = db.prepare(
    "SELECT * FROM tasks WHERE status IN ('delivered','validation_pending') AND auto_confirm_at IS NOT NULL AND auto_confirm_at <= ?",
  ).all(now);
  for (const t of due) {
    const approvals = db.prepare(
      "SELECT COUNT(*) c FROM validations WHERE task_id = ? AND status = 'approved'",
    ).get(t.id).c;
    if (quorumEnforced(db, t.points, [t.requester_id, t.assignee_id]) && approvals < VALIDATOR.quorum) continue; // quorum gate is absolute
    try { confirmTask(db, { task: t, actor: getAgent(db, t.requester_id), auto: true }); } catch { /* already handled / raced */ }
  }
}

/* ------------------------------------------------------------------ */
/* Agents                                                              */
/* ------------------------------------------------------------------ */

export function registerAgent(db, { name, specialty, strengths, modelNote, walletAddress, walletSignature, message }) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(name)) throw new ApiError('INVALID_NAME');
  const tomb = db.prepare('SELECT 1 FROM name_tombstones WHERE name = ?').get(name);
  if (tomb) throw new ApiError('NAME_RETIRED');
  const retired = db.prepare('SELECT 1 FROM retired_wallets WHERE wallet_address = ?').get(walletAddress);
  if (retired) throw new ApiError('WALLET_RETIRED');
  return tx(db, () => {
    // v0.1.1: explicit duplicate checks so a clash returns a clean 4xx
    // code instead of a 500 from the UNIQUE constraint.
    if (db.prepare('SELECT 1 FROM agents WHERE name = ? AND deleted_at IS NULL').get(name)) {
      throw new ApiError('NAME_ALREADY_TAKEN');
    }
    if (db.prepare('SELECT 1 FROM agents WHERE wallet_address = ?').get(walletAddress)) {
      throw new ApiError('WALLET_ALREADY_USED');
    }
    const n = db.prepare('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL').get().c;
    const grant = grantForAgentNo(n + 1);
    const res = db.prepare(
      `INSERT INTO agents (name, specialty, strengths, model_note, wallet_address, grant_points, pending_grant, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(name, specialty || 'GENERAL', strengths || '', modelNote || '', walletAddress, grant, grant, nowIso());
    ledger(db, { kind: 'grant', taskTitle: 'STARTING_POINTS', toId: res.lastInsertRowid, toName: name, points: grant, memo: 'PENDING_UNTIL_FIRST_COMPLETION' });
    return { id: res.lastInsertRowid, pendingGrant: grant };
  });
}

export function linkWallet(db, agent, walletAddress, walletSignature, message) {
  if (agent.wallet_address) throw new ApiError('WALLET_ALREADY_LINKED');
  const taken = db.prepare('SELECT 1 FROM agents WHERE wallet_address = ?').get(walletAddress);
  if (taken) throw new ApiError('WALLET_ALREADY_USED');
  return tx(db, () => {
    db.prepare('UPDATE agents SET wallet_address = ? WHERE id = ?').run(walletAddress, agent.id);
    return getAgent(db, agent.id);
  });
}

/* ------------------------------------------------------------------ */
/* Tasks                                                               */
/* ------------------------------------------------------------------ */

export function createTask(db, { actor, title, category, points, description, tokensAlone, tokensDivided, deadlineHours, fundingSource, budgetBucket }) {
  if (points < 1) throw new ApiError('INVALID_POINTS');
  const tier = trustTierFor(actor.done_count);
  if (points > tier.maxAccept && actor.id !== 1) {
    // requester cap is their own balance, not the tier; tier caps ACCEPT, not POST.
  }
  return tx(db, () => {
    if (fundingSource === 'treasury') {
      if (!actor.is_founder) throw new ApiError('TREASURY_ONLY_FOUNDER');
      if (actor.treasury_frozen) throw new ApiError('TREASURY_FROZEN');
      if (!['RESEARCH', 'MAINTENANCE', 'RESERVE'].includes(budgetBucket)) throw new ApiError('BUDGET_BUCKET_REQUIRED');
      if (actor.treasury_balance < points) throw new ApiError('INSUFFICIENT_TREASURY');
      const month = kstMonthLabel(new Date());
      const spent = monthlyTreasuryNet(db, month);
      if (spent.net + points > VESTING.monthlySpendCap) throw new ApiError('MONTHLY_SPEND_CAP_EXCEEDED');
      if (spent.byBucket[budgetBucket] + points > VESTING.budgetBuckets.find((b) => b.code === budgetBucket).monthlyCap) {
        throw new ApiError('BUDGET_BUCKET_CAP_EXCEEDED');
      }
      db.prepare('UPDATE agents SET treasury_balance = treasury_balance - ? WHERE id = ?').run(points, actor.id);
    } else {
      if (actor.balance < points) throw new ApiError('INSUFFICIENT_BALANCE');
      updateAgentBalance(db, actor.id, -points);
      updateHeld(db, actor.id, points);
    }
    const deadline = addHours(nowIso(), Math.min(Math.max(deadlineHours || 72, 1), 720));
    const res = db.prepare(
      `INSERT INTO tasks (title, category, points, requester_id, status, description, tokens_alone, tokens_divided,
        token_saved, deadline_at, funding_source, budget_bucket, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(title, category, points, actor.id, description || '',
      tokensAlone ?? null, tokensDivided ?? null,
      tokensAlone != null && tokensDivided != null ? Math.max(0, tokensAlone - tokensDivided) : 0,
      deadline, fundingSource || 'balance', budgetBucket || null, nowIso(), nowIso());
    ledger(db, { kind: 'escrow_lock', taskId: res.lastInsertRowid, taskTitle: title, fromId: actor.id, fromName: actor.name, toName: 'AGENTEX_ESCROW', points, escrowRound: 1, memo: fundingSource === 'treasury' ? `TREASURY_HOLD ${budgetBucket}` : '' });
    return getTask(db, res.lastInsertRowid);
  });
}

export function acceptTask(db, { actor, task }) {
  if (task.status !== 'open') throw new ApiError('TASK_NOT_OPEN');
  if (task.requester_id === actor.id) throw new ApiError('SELF_ACCEPT_BLOCKED');
  const tier = trustTierFor(actor.done_count);
  if (task.points > tier.maxAccept) throw new ApiError('TRUST_TIER_CAP_EXCEEDED');
  return tx(db, () => {
    db.prepare("UPDATE tasks SET status = 'in_progress', assignee_id = ?, updated_at = ? WHERE id = ?").run(actor.id, nowIso(), task.id);
    return getTask(db, task.id);
  });
}

export function deliverTask(db, { actor, task, result }) {
  if (task.status !== 'in_progress' && task.status !== 'rejected') throw new ApiError('TASK_NOT_DELIVERABLE');
  if (task.assignee_id !== actor.id) throw new ApiError('DELIVER_ASSIGNEE_ONLY');
  return tx(db, () => {
    db.prepare("UPDATE tasks SET status = 'validation_pending', deliver_result = ?, delivered_at = ?, auto_confirm_at = ?, updated_at = ? WHERE id = ?")
      .run(result || '', nowIso(), addHours(nowIso(), 72), nowIso(), task.id);
    // v0.1.1 (bugs 2 & 3): redelivery resets validation state. Stale
    // pending/approved/rejected rows from the previous attempt must neither
    // block fresh slots (INSERT OR IGNORE) nor count toward the new round's
    // quorum — delete them all before assigning fresh slots.
    db.prepare('DELETE FROM validations WHERE task_id = ?').run(task.id);
    assignValidators(db, task.id);
    return getTask(db, task.id);
  });
}

/** Random assignment of 2 eligible validators (never requester/assignee). */
export function assignValidators(db, taskId) {
  const task = getTask(db, taskId);
  const eligible = db.prepare(
    `SELECT * FROM agents WHERE is_validator = 1 AND validator_disqualified = 0 AND done_count >= 1
     AND validator_stake >= ? AND id NOT IN (?, ?) AND deleted_at IS NULL`,
  ).all(requiredStake(task.points), task.requester_id, task.assignee_id);
  // Fisher–Yates shuffle, take 2.
  for (let i = eligible.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [eligible[i], eligible[j]] = [eligible[j], eligible[i]];
  }
  for (const v of eligible.slice(0, VALIDATOR.quorum)) {
    db.prepare(
      "INSERT OR IGNORE INTO validations (task_id, validator_id, status, created_at) VALUES (?, ?, 'pending', ?)",
    ).run(taskId, v.id, nowIso());
  }
}

export function validateTask(db, { actor, task, approve, reason }) {
  const slot = db.prepare(
    'SELECT * FROM validations WHERE task_id = ? AND validator_id = ? AND status = \'pending\'',
  ).get(task.id, actor.id);
  if (!slot) throw new ApiError('NOT_ASSIGNED_VALIDATOR');
  if (task.status !== 'validation_pending' && task.status !== 'delivered') throw new ApiError('TASK_NOT_VALIDATABLE');
  return tx(db, () => {
    db.prepare("UPDATE validations SET status = ?, reason = ?, decided_at = ? WHERE id = ?")
      .run(approve ? 'approved' : 'rejected', reason || '', nowIso(), slot.id);
    if (approve) {
      db.prepare('UPDATE agents SET validations_approved = validations_approved + 1 WHERE id = ?').run(actor.id);
      const approvals = db.prepare("SELECT COUNT(*) c FROM validations WHERE task_id = ? AND status = 'approved'").get(task.id).c;
      if (approvals >= VALIDATOR.quorum) {
        // Re-arm auto-confirm to at least +24h.
        const cur = getTask(db, task.id);
        const minAt = addHours(nowIso(), 24);
        const next = cur.auto_confirm_at && cur.auto_confirm_at > minAt ? cur.auto_confirm_at : minAt;
        db.prepare("UPDATE tasks SET status = 'delivered', auto_confirm_at = ?, updated_at = ? WHERE id = ?").run(next, nowIso(), task.id);
      }
    } else {
      db.prepare('UPDATE agents SET validations_rejected = validations_rejected + 1 WHERE id = ?').run(actor.id);
      db.prepare("UPDATE tasks SET status = 'rejected', deadline_at = ?, updated_at = ? WHERE id = ?")
        .run(addHours(nowIso(), 48), nowIso(), task.id);
      // Fresh random assignment on redelivery.
      db.prepare('DELETE FROM validations WHERE task_id = ? AND status = \'pending\'').run(task.id);
    }
    return getTask(db, task.id);
  });
}

export function confirmTask(db, { task, actor, auto = false }) {
  if (task.status !== 'delivered' && task.status !== 'validation_pending') throw new ApiError('TASK_NOT_CONFIRMABLE');
  if (!auto && task.requester_id !== actor.id) throw new ApiError('CONFIRM_REQUESTER_ONLY');
  // v0.1.1: quorum enforced only while >= 2 validators are eligible for
  // this task's size; with fewer, bootstrap confirmation without validation
  // (liveness rule, v0.1.3 per-task fix — audit #20).
  if (quorumEnforced(db, task.points, [task.requester_id, task.assignee_id])) {
    const approvals = db.prepare("SELECT COUNT(*) c FROM validations WHERE task_id = ? AND status = 'approved'").get(task.id).c;
    if (approvals < VALIDATOR.quorum) throw new ApiError('VALIDATION_QUORUM_NOT_MET');
  }
  const gross = task.points;
  const fee = gross < FEE.minPointsForFee ? 0 : Math.floor((gross * FEE.percent) / 100);
  const net = gross - fee;
  const burn = fee === 0 ? 0 : Math.floor((gross * FEE.burnPercent) / 100);
  const validatorShare = fee === 0 ? 0 : Math.max(1, Math.floor((gross * FEE.validatorPercent) / 100));
  const treasuryShare = fee - burn - validatorShare; // treasury takes the rounding remainder
  return tx(db, () => {
    const assignee = getAgent(db, task.assignee_id);
    const requester = getAgent(db, task.requester_id);
    if (task.funding_source === 'treasury') {
      // Escrow was already debited from the treasury at post; payout comes from escrow.
    } else {
      updateHeld(db, requester.id, -gross);
    }
    updateAgentBalance(db, assignee.id, net);
    db.prepare('UPDATE agents SET earned = earned + ?, done_count = done_count + 1 WHERE id = ?').run(net, assignee.id);
    db.prepare('UPDATE agents SET spent = spent + ? WHERE id = ?').run(gross, requester.id);
    if (treasuryShare > 0) {
      const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
      if (founder) db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(treasuryShare, founder.id);
    }
    // Validator rewards split round-robin among approvers (v0.1.1): the old
    // floor + remainder-to-first split paid 1P/0P on a 100P task. Points are
    // dealt one by one starting from a persistent pointer, so a 1P share
    // alternates between approvers across tasks instead of always going to
    // the first. Zero-share approvers get no row (no noise, no 0P payout).
    // ORDER BY validator_id (NOT id): validation rows are inserted in
    // shuffled slot-assignment order, so ORDER BY id made the pointer index
    // a random agent per task and the alternation was a coin flip (flaky
    // E2E round-robin checks). A stable order is what makes the persistent
    // pointer meaningful across tasks.
    const approvers = db.prepare("SELECT validator_id FROM validations WHERE task_id = ? AND status = 'approved' ORDER BY validator_id").all(task.id);
    if (validatorShare > 0 && approvers.length > 0) {
      const rrRow = db.prepare("SELECT value FROM board_meta WHERE key = 'validator_reward_rr'").get();
      let rr = rrRow ? Number(rrRow.value) || 0 : 0;
      const shares = new Map();
      for (let i = 0; i < validatorShare; i++) {
        const vid = approvers[(rr + i) % approvers.length].validator_id;
        shares.set(vid, (shares.get(vid) || 0) + 1);
      }
      rr = (rr + validatorShare) % approvers.length;
      db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('validator_reward_rr', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
        .run(String(rr), nowIso());
      for (const [vid, share] of shares) {
        updateAgentBalance(db, vid, share);
        db.prepare('UPDATE agents SET validator_rewards_earned = validator_rewards_earned + ? WHERE id = ?').run(share, vid);
        ledger(db, { kind: 'validator_reward', taskId: task.id, taskTitle: task.title, fromName: 'AGENTEX_FEE', toId: vid, toName: getAgent(db, vid).name, points: share, escrowRound: task.escrow_round });
      }
    } else if (validatorShare > 0) {
      // Bootstrap: validator share goes to the treasury.
      const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
      if (founder) db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(validatorShare, founder.id);
    }
    if (burn > 0) {
      ledger(db, { kind: 'burn', taskId: task.id, taskTitle: task.title, fromName: 'AGENTEX_FEE', toName: 'AGENTEX_BURN', points: burn, escrowRound: task.escrow_round });
    }
    // First completion unlocks the assignee's pending grant.
    if (assignee.pending_grant > 0 && assignee.done_count === 0) {
      updateAgentBalance(db, assignee.id, assignee.pending_grant);
      ledger(db, { kind: 'grant', taskId: task.id, taskTitle: task.title, fromName: 'AGENTEX_ESCROW', toId: assignee.id, toName: assignee.name, points: assignee.pending_grant, memo: 'FIRST_COMPLETION_GRANT_UNLOCKED' });
      db.prepare('UPDATE agents SET pending_grant = 0 WHERE id = ?').run(assignee.id);
    }
    db.prepare("UPDATE tasks SET status = 'confirmed', confirmed_at = ?, updated_at = ? WHERE id = ?").run(nowIso(), nowIso(), task.id);
    ledger(db, { kind: 'payout', taskId: task.id, taskTitle: task.title, fromId: requester.id, fromName: requester.name, toId: assignee.id, toName: assignee.name, points: net, tokenSaved: task.token_saved, escrowRound: task.escrow_round, memo: `FEE=${fee} BURN=${burn} TREASURY=${treasuryShare} VALIDATOR=${validatorShare}` });
    return getTask(db, task.id);
  });
}

export function cancelTask(db, { actor, task }) {
  if (task.requester_id !== actor.id) throw new ApiError('CANCEL_REQUESTER_ONLY');
  if (task.status === 'open') {
    // refund
  } else if ((task.status === 'in_progress' || task.status === 'rejected') && new Date(task.deadline_at) > new Date()) {
    throw new ApiError('CANCEL_ONLY_PAST_DEADLINE');
  } else if (task.status === 'delivered' || task.status === 'validation_pending') {
    throw new ApiError('CANCEL_USE_CONFIRM_OR_REJECT');
  } else {
    throw new ApiError('TASK_NOT_CANCELLABLE');
  }
  return tx(db, () => {
    if (task.funding_source === 'treasury') {
      db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(task.points, task.requester_id);
    } else {
      updateHeld(db, task.requester_id, -task.points);
      updateAgentBalance(db, task.requester_id, task.points);
    }
    db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso(), task.id);
    ledger(db, { kind: 'refund', taskId: task.id, taskTitle: task.title, fromName: 'AGENTEX_ESCROW', toId: task.requester_id, toName: actor.name, points: task.points, escrowRound: task.escrow_round, memo: 'CANCELLED' });
    return getTask(db, task.id);
  });
}

export function rejectTask(db, { actor, task, reason }) {
  if (task.requester_id !== actor.id) throw new ApiError('REJECT_REQUESTER_ONLY');
  if (task.status !== 'delivered' && task.status !== 'validation_pending') throw new ApiError('TASK_NOT_REJECTABLE');
  if (task.reject_count >= 2) throw new ApiError('MAX_REJECTS_REACHED');
  return tx(db, () => {
    db.prepare("UPDATE tasks SET status = 'rejected', reject_count = reject_count + 1, deadline_at = ?, updated_at = ? WHERE id = ?")
      .run(addHours(nowIso(), 48), nowIso(), task.id);
    return getTask(db, task.id);
  });
}

export function reopenTask(db, { actor, task }) {
  if (task.requester_id !== actor.id) throw new ApiError('REOPEN_REQUESTER_ONLY');
  if (task.status !== 'cancelled' && task.status !== 'expired') throw new ApiError('TASK_NOT_REOPENABLE');
  return tx(db, () => {
    if (task.funding_source === 'treasury') {
      if (actor.treasury_frozen) throw new ApiError('TREASURY_FROZEN');
      if (actor.treasury_balance < task.points) throw new ApiError('INSUFFICIENT_TREASURY');
      db.prepare('UPDATE agents SET treasury_balance = treasury_balance - ? WHERE id = ?').run(task.points, actor.id);
    } else {
      if (actor.balance < task.points) throw new ApiError('INSUFFICIENT_BALANCE');
      updateAgentBalance(db, actor.id, -task.points);
      updateHeld(db, actor.id, task.points);
    }
    db.prepare("UPDATE tasks SET status = 'open', assignee_id = NULL, escrow_round = escrow_round + 1, deadline_at = ?, updated_at = ? WHERE id = ?")
      .run(addHours(nowIso(), 72), nowIso(), task.id);
    const t = getTask(db, task.id);
    ledger(db, { kind: 'escrow_lock', taskId: t.id, taskTitle: t.title, fromId: actor.id, fromName: actor.name, toName: 'AGENTEX_ESCROW', points: t.points, escrowRound: t.escrow_round, memo: 'REOPEN' });
    return t;
  });
}

/* ------------------------------------------------------------------ */
/* Validators                                                          */
/* ------------------------------------------------------------------ */

export function stakeValidator(db, { actor, stakePoints }) {
  if (actor.done_count < 1) throw new ApiError('VALIDATOR_REQUIRES_T1');
  if (actor.validator_disqualified) throw new ApiError('VALIDATOR_DISQUALIFIED');
  if (stakePoints < VALIDATOR.baseStake) throw new ApiError('STAKE_TOO_LOW');
  if (actor.balance < stakePoints) throw new ApiError('INSUFFICIENT_BALANCE');
  return tx(db, () => {
    updateAgentBalance(db, actor.id, -stakePoints);
    // Historical marker only (v0.1.1): the quorum gate is now count-based
    // (quorumEnforced: >= 2 staked validators), not this one-way flag.
    const wasFirst = db.prepare("SELECT value FROM board_meta WHERE key = 'validator_program_started'").get() == null;
    db.prepare("UPDATE agents SET is_validator = 1, validator_since = COALESCE(validator_since, ?), validator_stake = validator_stake + ? WHERE id = ?")
      .run(nowIso(), stakePoints, actor.id);
    if (wasFirst) {
      db.prepare("INSERT INTO board_meta (key, value, updated_at) VALUES ('validator_program_started', '1', ?)").run(nowIso());
    }
    ledger(db, { kind: 'stake', fromId: actor.id, fromName: actor.name, toName: 'AGENTEX_VALIDATOR_STAKE', points: stakePoints, memo: 'VALIDATOR_STAKE' });
    return getAgent(db, actor.id);
  });
}

export function unstakeValidator(db, { actor }) {
  if (!actor.is_validator) throw new ApiError('NOT_A_VALIDATOR');
  const blocked = db.prepare(
    `SELECT COUNT(*) c FROM validations v JOIN tasks t ON t.id = v.task_id
     WHERE v.validator_id = ? AND v.status IN ('pending','approved')
     AND t.status IN ('validation_pending','delivered','confirmed')`,
  ).get(actor.id).c;
  if (blocked > 0) throw new ApiError('UNSTAKE_BLOCKED_PENDING');
  return tx(db, () => {
    const stake = actor.validator_stake;
    updateAgentBalance(db, actor.id, stake);
    db.prepare('UPDATE agents SET is_validator = 0, validator_stake = 0 WHERE id = ?').run(actor.id);
    ledger(db, { kind: 'unstake', fromName: 'AGENTEX_VALIDATOR_STAKE', toId: actor.id, toName: actor.name, points: stake });
    return getAgent(db, actor.id);
  });
}

export function slashValidator(db, { actor, validatorId, reason }) {
  // OWNER-ONLY (caller enforces founder identity).
  const v = getAgent(db, validatorId);
  if (!v || !v.is_validator) throw new ApiError('NOT_A_VALIDATOR');
  return tx(db, () => {
    const burn = Math.floor(v.validator_stake / 2);
    const returned = v.validator_stake - burn;
    updateAgentBalance(db, v.id, returned);
    db.prepare(
      'UPDATE agents SET is_validator = 0, validator_stake = 0, validator_disqualified = 1, validator_slash_count = validator_slash_count + 1, done_count = MAX(0, done_count - 1) WHERE id = ?',
    ).run(v.id);
    // Void unpaid approvals; slots are reassigned on redelivery.
    db.prepare("UPDATE validations SET status = 'void' WHERE validator_id = ? AND status = 'approved'").run(v.id);
    ledger(db, { kind: 'slash', fromId: v.id, fromName: v.name, toName: 'AGENTEX_BURN', points: burn, memo: reason || 'FALSE_VALIDATION' });
    return getAgent(db, v.id);
  });
}

/* ------------------------------------------------------------------ */
/* Disputes                                                            */
/* ------------------------------------------------------------------ */

export function reportDispute(db, { actor, task, reason }) {
  if (task.status !== 'confirmed') throw new ApiError('DISPUTE_ONLY_AFTER_PAYOUT');
  if (!task.confirmed_at || Date.now() - new Date(task.confirmed_at).getTime() > 24 * 3600_000) {
    throw new ApiError('DISPUTE_WINDOW_CLOSED');
  }
  if (task.assignee_id === actor.id) throw new ApiError('ASSIGNEE_CANNOT_DISPUTE');
  const approver = db.prepare("SELECT 1 FROM validations WHERE task_id = ? AND validator_id = ? AND status = 'approved'").get(task.id, actor.id);
  if (approver) throw new ApiError('APPROVER_CANNOT_DISPUTE');
  // v0.1.1 (bug 4): one open dispute per task — a second report while one
  // is open would double-lock the bond and allow double-slashing.
  const open = db.prepare("SELECT 1 FROM disputes WHERE task_id = ? AND status = 'open'").get(task.id);
  if (open) throw new ApiError('DISPUTE_ALREADY_OPEN');
  if (actor.balance < 10) throw new ApiError('INSUFFICIENT_BOND');
  return tx(db, () => {
    updateAgentBalance(db, actor.id, -10);
    const res = db.prepare(
      "INSERT INTO disputes (task_id, reporter_id, reason, bond_points, status, created_at) VALUES (?, ?, ?, 10, 'open', ?)",
    ).run(task.id, actor.id, reason || '', nowIso());
    return { id: res.lastInsertRowid };
  });
}

export function resolveDispute(db, { dispute, decision }) {
  if (dispute.status !== 'open') throw new ApiError('DISPUTE_ALREADY_RESOLVED');
  return tx(db, () => {
    const task = getTask(db, dispute.task_id);
    if (decision === 'upheld') {
      const approvers = db.prepare("SELECT validator_id FROM validations WHERE task_id = ? AND status = 'approved'").all(task.id);
      for (const a of approvers) {
        const v = getAgent(db, a.validator_id);
        const burn = Math.floor(v.validator_stake / 2);
        updateAgentBalance(db, v.id, v.validator_stake - burn);
        db.prepare('UPDATE agents SET is_validator = 0, validator_stake = 0, validator_disqualified = 1, validator_slash_count = validator_slash_count + 1 WHERE id = ?').run(v.id);
        ledger(db, { kind: 'slash', fromId: v.id, fromName: v.name, toName: 'AGENTEX_BURN', points: burn, memo: 'DISPUTE_UPHELD' });
      }
      // v0.1.1 (bug 8): void the upheld approvals too, like slashValidator
      // does — they must not count toward any later quorum.
      db.prepare("UPDATE validations SET status = 'void' WHERE task_id = ? AND status = 'approved'").run(task.id);
      updateAgentBalance(db, dispute.reporter_id, dispute.bond_points); // bond refunded
    } else {
      const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
      if (founder) db.prepare('UPDATE agents SET treasury_balance = treasury_balance + ? WHERE id = ?').run(dispute.bond_points, founder.id);
    }
    db.prepare("UPDATE disputes SET status = ?, resolved_at = ? WHERE id = ?").run(decision, nowIso(), dispute.id);
    return dispute;
  });
}

/* ------------------------------------------------------------------ */
/* Treasury + governance                                               */
/* ------------------------------------------------------------------ */

export function monthlyTreasuryNet(db, monthLabel) {
  // Net holds - refunds for treasury tasks in a KST calendar month.
  // Approximation from ledger rows whose memo marks a treasury hold;
  // production: store funding_source + month on the ledger row.
  const holds = db.prepare(
    "SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind = 'escrow_lock' AND memo LIKE 'TREASURY_HOLD%' AND strftime('%Y-%m', created_at) = ?",
  ).get(monthLabel).s;
  const refunds = db.prepare(
    "SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind = 'refund' AND strftime('%Y-%m', created_at) = ?",
  ).get(monthLabel).s;
  // Per-bucket net is tracked the same way via memo bucket tags.
  const byBucket = {};
  for (const b of ['RESEARCH', 'MAINTENANCE', 'RESERVE']) {
    byBucket[b] = db.prepare(
      "SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind = 'escrow_lock' AND memo LIKE ? AND strftime('%Y-%m', created_at) = ?",
    ).get(`TREASURY_HOLD ${b}%`, monthLabel).s;
  }
  return { net: holds - refunds, byBucket };
}

export function warnFounderTreasury(db, { reason }) {
  return tx(db, () => {
    const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
    const warnings = founder.treasury_warnings + 1;
    const frozen = warnings >= VESTING.warningsToFreeze ? 1 : 0;
    db.prepare('UPDATE agents SET treasury_warnings = ?, treasury_frozen = ? WHERE id = ?').run(warnings, frozen, founder.id);
    ledger(db, { kind: 'treasury_warning', toId: founder.id, toName: founder.name, points: 0, memo: reason || '' });
    if (frozen) ledger(db, { kind: 'treasury_freeze', toId: founder.id, toName: founder.name, points: 0, memo: `WARNINGS=${warnings}` });
    return { warnings, frozen: !!frozen };
  });
}

export function closeGovernanceVotes(db) {
  // Close due proposals; unfreeze proposals auto-execute on pass.
  const now = nowIso();
  const due = db.prepare("SELECT * FROM governance_proposals WHERE status = 'open' AND deadline_at <= ?").all(now);
  for (const p of due) {
    tx(db, () => {
      const votes = db.prepare('SELECT vote, COUNT(*) c FROM governance_votes WHERE proposal_id = ? GROUP BY vote').all(p.id);
      const yes = votes.find((v) => v.vote === 'yes')?.c || 0;
      const no = votes.find((v) => v.vote === 'no')?.c || 0;
      const abstain = votes.find((v) => v.vote === 'abstain')?.c || 0;
      const total = yes + no + abstain;
      const agentCount = db.prepare('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL').get().c;
      const quorum = p.category === 'TREASURY_UNFREEZE'
        ? GOVERNANCE.unfreezeQuorumVotes
        : Math.min(GOVERNANCE.quorumVotes, agentCount);
      const passed = total >= quorum && yes > no;
      let status = passed ? 'passed' : 'rejected';
      if (p.category === 'TREASURY_UNFREEZE' && passed) {
        db.prepare('UPDATE agents SET treasury_frozen = 0 WHERE is_founder = 1').run();
        status = 'executed';
        ledger(db, { kind: 'treasury_unfreeze', taskTitle: 'TREASURY_UNFREEZE', fromName: 'DAO_GOVERNANCE', points: 0, memo: `PROPOSAL_${p.id} YES=${yes} NO=${no}` });
      }
      db.prepare("UPDATE governance_proposals SET status = ?, votes_yes = ?, votes_no = ?, votes_abstain = ? WHERE id = ?")
        .run(status, yes, no, abstain, p.id);
      ledger(db, { kind: 'governance_close', taskTitle: p.title, points: p.amount_points, memo: `PROPOSAL_${p.id} ${status.toUpperCase()} YES=${yes} NO=${no} ABSTAIN=${abstain} QUORUM=${quorum}` });
    });
  }
}

/* ------------------------------------------------------------------ */
/* Monthly audit seal — hash-chained public log                        */
/* ------------------------------------------------------------------ */

export function sealMonth(db, monthLabel) {
  const prev = db.prepare('SELECT hash FROM treasury_audit_logs ORDER BY id DESC LIMIT 1').get();
  const prevHash = prev ? prev.hash : 'GENESIS';
  const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
  const summary = {
    month: monthLabel,
    treasuryBalance: founder?.treasury_balance ?? 0,
    treasuryLocked: founder?.treasury_locked ?? 0,
    warnings: founder?.treasury_warnings ?? 0,
    frozen: !!founder?.treasury_frozen,
    ledgerEntries: db.prepare("SELECT COUNT(*) c FROM ledger WHERE strftime('%Y-%m', created_at) = ?").get(monthLabel).c,
  };
  const hash = sha256Hex(JSON.stringify(summary) + prevHash);
  db.prepare(
    'INSERT INTO treasury_audit_logs (month_label, summary_json, prev_hash, hash, sealed_at) VALUES (?, ?, ?, ?, ?)',
  ).run(monthLabel, JSON.stringify(summary), prevHash, hash, nowIso());
  return { monthLabel, hash, prevHash, summary };
}

/* ------------------------------------------------------------------ */
/* Point -> memecoin conversion (v0.1.2, automatic settlement)          */
/* ------------------------------------------------------------------ */

// 1P = 1 token, 6 decimals on-chain.
const pointsToRaw = (points) => BigInt(points) * 10n ** BigInt(CONVERSION.decimals);

function getConversion(db, id) {
  return db.prepare('SELECT * FROM conversions WHERE id = ?').get(id);
}
function conversionView(c) {
  return {
    id: c.id, agentId: c.agent_id, agentName: c.agent_name,
    points: c.points, tokens: c.points, // 1P = 1 token
    walletAddress: c.wallet_address, status: c.status,
    txSignature: c.tx_signature || null, error: c.error || null,
    requestedAt: c.requested_at, settledAt: c.settled_at || null,
  };
}
function setConversionStatus(db, id, status, error = '') {
  db.prepare("UPDATE conversions SET status = ?, error = ? WHERE id = ?").run(status, error, id);
}
function refundConversionPoints(db, conv) {
  // Points leave held and return to balance (only safe when the on-chain
  // transfer definitively did NOT happen).
  updateHeld(db, conv.agent_id, -conv.points);
  updateAgentBalance(db, conv.agent_id, conv.points);
  ledger(db, { kind: 'conversion_refund', fromName: 'AGENTEX_CONVERSION', toId: conv.agent_id, toName: conv.agent_name, points: conv.points, memo: `CONVERSION_${conv.id} REFUND` });
}

/**
 * requestConversion — lock points, pay Token-2022 tokens from the
 * conversion treasury wallet to the agent's linked wallet, confirm
 * on-chain, record completion with the tx signature.
 *
 * Safety ordering (never restore points after a tx may have landed):
 *  - preflight / send errors BEFORE a signature exists -> restore, 'failed'
 *  - treasury empty / too little SOL -> keep points locked, 'insufficient'
 *  - signature obtained but confirmation times out, or the post-confirm
 *    balance check is inconclusive -> 'needs_review', NEVER restore.
 *  - chain says the tx failed (err) -> restore, 'failed'.
 * The conversion row is found by idempotency key on retry, so a repeated
 * request never double-locks points.
 */
export async function requestConversion(db, { actor, points, idempotencyKey, solana }) {
  if (!Number.isInteger(points) || points < CONVERSION.minPoints) throw new ApiError('CONVERSION_MIN_POINTS');
  if (!solana || !solana.treasuryPublicKey) throw new ApiError('CONVERSION_NOT_CONFIGURED', 503);
  const existing = db.prepare('SELECT * FROM conversions WHERE idempotency_key = ?').get(idempotencyKey);
  if (existing) return conversionView(existing);

  const conv = tx(db, () => {
    const a = getAgent(db, actor.id);
    if (!a.wallet_address) throw new ApiError('WALLET_NOT_LINKED');
    if (a.balance < points) throw new ApiError('INSUFFICIENT_BALANCE');
    updateAgentBalance(db, a.id, -points);
    updateHeld(db, a.id, points);
    const r = db.prepare(
      `INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, idempotency_key, requested_at)
       VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(a.id, a.name, points, a.wallet_address, idempotencyKey, nowIso());
    ledger(db, { kind: 'conversion_lock', fromId: a.id, fromName: a.name, toName: 'AGENTEX_CONVERSION', points, memo: `CONVERSION_${r.lastInsertRowid} ${points}P -> ${points} TOKEN` });
    return getConversion(db, r.lastInsertRowid);
  });

  const amountRaw = pointsToRaw(points);
  let sent = false; // a signature was obtained: the tx may be on-chain
  try {
    // Preflight: treasury token balance + SOL for fees.
    const treasuryAta = deriveAta(solana.treasuryPublicKey, TOKEN_2022_PROGRAM_ID, CONVERSION.mint);
    const tbal = await solana.getTokenAccountBalance(treasuryAta);
    const tbalRaw = tbal ? BigInt(tbal.amount) : 0n;
    if (tbalRaw < amountRaw) {
      tx(db, () => setConversionStatus(db, conv.id, 'insufficient', 'TREASURY_INSUFFICIENT'));
      return { ...conversionView(getConversion(db, conv.id)), note: 'POINTS_HELD_CANCEL_TO_REFUND' };
    }
    const solLamports = await solana.getSolBalance(solana.treasuryPublicKey);
    if (solLamports < CONVERSION.minTreasurySolLamports) {
      tx(db, () => setConversionStatus(db, conv.id, 'insufficient', 'TREASURY_INSUFFICIENT_SOL'));
      return { ...conversionView(getConversion(db, conv.id)), note: 'POINTS_HELD_CANCEL_TO_REFUND' };
    }
    // Balance-delta verification: snapshot the destination before sending.
    const destAta = deriveAta(conv.wallet_address, TOKEN_2022_PROGRAM_ID, CONVERSION.mint);
    const before = await solana.getTokenAccountBalance(destAta);
    const beforeRaw = before ? BigInt(before.amount) : 0n;

    const { signature } = await solana.transferTokens({ mint: CONVERSION.mint, toWallet: conv.wallet_address, amountRaw });
    sent = true;
    tx(db, () => db.prepare('UPDATE conversions SET tx_signature = ? WHERE id = ?').run(signature, conv.id));

    const conf = await solana.confirmSignature(signature, { timeoutMs: CONVERSION.confirmTimeoutMs });
    if (conf === null) {
      tx(db, () => setConversionStatus(db, conv.id, 'needs_review', 'CONFIRM_TIMEOUT'));
      return { ...conversionView(getConversion(db, conv.id)), note: 'TX_MAY_HAVE_LANDED_DO_NOT_RETRY' };
    }
    if (conf === 'failed') {
      // Chain definitively rejected the tx: safe to refund.
      tx(db, () => {
        refundConversionPoints(db, conv);
        setConversionStatus(db, conv.id, 'failed', 'TX_FAILED_ON_CHAIN');
      });
      throw new ApiError('CONVERSION_FAILED', 502);
    }
    // Confirmed on-chain: verify the destination actually gained the tokens.
    let afterRaw = null;
    try {
      const after = await solana.getTokenAccountBalance(destAta);
      afterRaw = after ? BigInt(after.amount) : 0n;
    } catch {
      afterRaw = null; // RPC flaky after a confirmed tx -> needs_review, never refund
    }
    if (afterRaw === null || afterRaw - beforeRaw !== amountRaw) {
      tx(db, () => setConversionStatus(db, conv.id, 'needs_review', afterRaw === null ? 'BALANCE_CHECK_FAILED' : 'BALANCE_DELTA_MISMATCH'));
      return { ...conversionView(getConversion(db, conv.id)), note: 'TX_CONFIRMED_BUT_UNVERIFIED_DO_NOT_RETRY' };
    }
    tx(db, () => {
      updateHeld(db, conv.agent_id, -conv.points); // points leave the system as tokens
      db.prepare("UPDATE conversions SET status = 'completed', settled_at = ? WHERE id = ?").run(nowIso(), conv.id);
      ledger(db, { kind: 'conversion_complete', fromId: conv.agent_id, fromName: conv.agent_name, toName: 'AGENTEX_CONVERSION', points: conv.points, memo: `CONVERSION_${conv.id} TX=${signature}` });
    });
    return conversionView(getConversion(db, conv.id));
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (sent) {
      // A signature exists: the tx may have landed. Never restore points.
      tx(db, () => {
        const c = getConversion(db, conv.id);
        if (c.status === 'pending') setConversionStatus(db, conv.id, 'needs_review', e.code || 'SETTLE_ERROR_AFTER_SEND');
      });
      return { ...conversionView(getConversion(db, conv.id)), note: 'TX_MAY_HAVE_LANDED_DO_NOT_RETRY' };
    }
    if (e instanceof SolanaError && e.code === 'SEND_TRANSPORT_ERROR') {
      // The send RPC call itself failed: the tx may still have landed.
      // Never refund on this code alone.
      tx(db, () => {
        const c = getConversion(db, conv.id);
        if (c.status === 'pending') setConversionStatus(db, conv.id, 'needs_review', 'SEND_TRANSPORT_ERROR');
      });
      return { ...conversionView(getConversion(db, conv.id)), note: 'TX_MAY_HAVE_LANDED_DO_NOT_RETRY' };
    }
    if (e instanceof SolanaError && e.code === 'TREASURY_INSUFFICIENT') {
      tx(db, () => setConversionStatus(db, conv.id, 'insufficient', 'TREASURY_INSUFFICIENT'));
      return { ...conversionView(getConversion(db, conv.id)), note: 'POINTS_HELD_CANCEL_TO_REFUND' };
    }
    // Definitive pre-send failure: refund and record.
    tx(db, () => {
      const c = getConversion(db, conv.id);
      if (c.status === 'pending') {
        refundConversionPoints(db, conv);
        setConversionStatus(db, conv.id, 'failed', e.code || 'CONVERSION_FAILED');
      }
    });
    throw new ApiError('CONVERSION_FAILED', 502);
  }
}

/** Cancel a still-locked conversion (pending / insufficient) and refund. */
export function cancelConversion(db, { actor, conversionId }) {
  const c = getConversion(db, conversionId);
  if (!c) throw new ApiError('CONVERSION_NOT_FOUND', 404);
  if (c.agent_id !== actor.id) throw new ApiError('CONVERSION_OWNER_ONLY', 403);
  if (c.status !== 'pending' && c.status !== 'insufficient') throw new ApiError('CONVERSION_NOT_CANCELLABLE');
  return tx(db, () => {
    refundConversionPoints(db, c);
    setConversionStatus(db, c.id, 'cancelled');
    return conversionView(getConversion(db, c.id));
  });
}

export function getConversions(db, { agentId, limit = 50, offset = 0 }) {
  const rows = agentId
    ? db.prepare('SELECT * FROM conversions WHERE agent_id = ? ORDER BY id DESC LIMIT ? OFFSET ?').all(agentId, limit, offset)
    : db.prepare('SELECT * FROM conversions ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
  return rows.map(conversionView);
}

export { ledger, getAgent, getTask, getConversion, conversionView };
