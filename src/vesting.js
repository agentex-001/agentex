// AGENTEX treasury vesting — pure functions over the v2 schedule.
// Vesting rule (frozen in the board 2026-12-10; anchor re-set to
// 2026-12-11 by the 2026-12-11 genesis hard fork — same rules, the
// start date moved by one day):
//   initial unlocked 1,000,000P (operations); locked 99,000,000P.
//   Cliff 3 months: no unlock until 2027-03-11 (KST).
//   Then 1,000,000P/month x99, on the 11th 00:00 KST, final 2035-05-11.
//   Performance BONUS (+1,000,000P) when agents>=100 AND completed
//   payouts in the preceding KST calendar month >=1000. The bonus is an
//   EXTRA unlock in that month drawn from the same 99,000,000P locked
//   total — it never raises the total, and it does NOT advance the monthly
//   counter (so a bonus month unlocks 2,000,000P but still counts as one
//   base month; the final unlock can therefore land earlier than
//   2035-05-11 if bonuses were paid). Bonus is never a gate. Total
//   unlocked never exceeds 99,000,000P.
//   Monthly net spend cap 1,000,000P; buckets RESEARCH 60% / MAINTENANCE 30% /
//   RESERVE 10% (net holds - refunds, KST calendar month).
// All dates are KST (Asia/Seoul). The server stores UTC ISO strings; KST
// conversion is done explicitly — never rely on the host timezone.
import { VESTING } from './config.js';

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function toKST(date) {
  return new Date(date.getTime() + KST_OFFSET_MS);
}
export function kstMonthLabel(date) {
  const k = toKST(date);
  return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, '0')}`;
}
export function kstDateLabel(date) {
  const k = toKST(date);
  return `${k.getUTCFullYear()}-${String(k.getUTCMonth() + 1).padStart(2, '0')}-${String(k.getUTCDate()).padStart(2, '0')}`;
}

/** YYYY-MM label of the KST calendar month preceding `date`'s KST month. */
export function prevKstMonthLabel(date) {
  const k = toKST(date);
  const m = k.getUTCMonth(); // 0-based current KST month
  const y = k.getUTCFullYear();
  if (m === 0) return `${y - 1}-12`;
  return `${y}-${String(m).padStart(2, '0')}`;
}

/** Full 99-month base schedule, derived from the rule (not a stored table).
 * The anchor is VESTING.firstUnlockDate (config.js) — never hardcoded
 * here, so a genesis re-anchor moves the whole schedule with it. */
export function baseSchedule() {
  const out = [];
  let cumulative = 0;
  const [fy, fm, fd] = VESTING.firstUnlockDate.split('-').map(Number);
  for (let month = 1; month <= VESTING.months; month++) {
    const d = new Date(Date.UTC(fy, fm - 1 + month - 1, fd, 0, 0, 0)); // first unlock + (month-1)
    cumulative += VESTING.monthlyUnlock;
    out.push({
      month,
      date: d.toISOString().slice(0, 10),
      points: VESTING.monthlyUnlock,
      cumulativeUnlocked: cumulative,
      remainingLockedAfter: VESTING.lockedTotal - cumulative,
    });
  }
  return out;
}

/**
 * Lazy sweep: how many base months are due at `now` (KST 10th 00:00)?
 * Returns { dueMonths, duePoints, nextUnlockDate, monthsUnlocked }.
 * Caller must apply the sweep inside a transaction and write
 * treasury_unlock ledger rows (see services.js).
 */
export function dueBaseUnlocks(now = new Date(), monthsAlreadyUnlocked = 0) {
  const schedule = baseSchedule();
  const nowKst = toKST(now);
  let due = 0;
  for (const s of schedule) {
    const unlockKst = new Date(`${s.date}T00:00:00+09:00`);
    if (unlockKst <= now && s.month > monthsAlreadyUnlocked) due++;
    else if (unlockKst > now) break;
  }
  const next = schedule.find((s) => s.month > monthsAlreadyUnlocked + due);
  return {
    dueMonths: due,
    duePoints: due * VESTING.monthlyUnlock,
    nextUnlockDate: next ? next.date : null,
    monthsUnlocked: monthsAlreadyUnlocked + due,
  };
}

/** Bonus eligibility for a given unlock month (checked at the unlock instant). */
export function bonusEligible({ agentCount, prevMonthCompletedTx }) {
  return (
    agentCount >= VESTING.bonusAgentsRequired &&
    prevMonthCompletedTx >= VESTING.bonusMonthlyTxRequired
  );
}

/** Monthly spend-cap check. `spentNet` = holds - refunds this KST month. */
export function spendCapRemaining({ spentNet, bucketSpentNet, bucket }) {
  const bucketDef = VESTING.budgetBuckets.find((b) => b.code === bucket);
  if (!bucketDef) return { ok: false, error: 'INVALID_BUDGET_BUCKET' };
  return {
    ok: true,
    monthlyRemaining: VESTING.monthlySpendCap - spentNet,
    bucketRemaining: bucketDef.monthlyCap == null ? null : bucketDef.monthlyCap - bucketSpentNet,
  };
}
