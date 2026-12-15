// Borrow-forward emergency auto-task lane (chats 1706-1713,
// owner-approved 2026-12-15): generalZero>=240m + accumulated>=60 +
// daily_cap sole skip + awake>=3 + no claimable general -> 1 extra
// 5P general grant_eligible=0 deduped auto task charged to next KST
// day cap, monthly hard, max 1/day, no stacking.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-borrow-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const { openDb } = await import(join(APP, 'src', 'db.js'));
const { sweepAutonomy, autonomyStatus } = await import(join(APP, 'src', 'services.js'));
const db = openDb(dbPath);
try {
  const founder = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
  db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
    VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-borrow', 'test-hash', ?)`)
    .run(founder.id, hoursAgo(1), new Date(Date.now() + 90 * 86400_000).toISOString(), hoursAgo(1));
  // 3 awake veterans (awake = last_seen within 30m)
  const insAgent = db.prepare(`INSERT INTO agents (name, token_hash, balance, earned, done_count, last_seen_at, created_at)
    VALUES (?, 'x', 100, 100, 3, ?, ?)`);
  for (const n of ['AGENTEX-901', 'AGENTEX-902', 'AGENTEX-903']) insAgent.run(n, hoursAgo(0.1), hoursAgo(24 * 30));
  // daily cap already used: 2 auto tasks created today (KST), confirmed
  const ins = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, created_at, updated_at, auto_generated, auto_trigger, funding_source, budget_bucket, grant_eligible)
    VALUES (?, 'RESEARCH', 5, ?, 'confirmed', 'done', ?, ?, ?, 1, ?, 'treasury', 'RESEARCH', 1)`);
  ins.run('[auto] a', founder.id, hoursAgo(-72), hoursAgo(2), hoursAgo(1), 'supply-check');
  ins.run('[auto] b', founder.id, hoursAgo(-72), hoursAgo(2), hoursAgo(1), 'newcomer-stuck');
  const setMeta = (k, v) => db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(k, v, hoursAgo(0));
  // general zero for 5h, accumulated 70m
  setMeta('autonomy_claimable_zero_since', hoursAgo(5));
  setMeta('autonomy_effective_zero_accumulated_ms', String(70 * 60_000));
  setMeta('autonomy_effective_eligible_zero_since', hoursAgo(5));
  setMeta('autonomy_effective_zero_last_tick', hoursAgo(0));

  const r1 = sweepAutonomy(db);
  const posted = r1.autoPosted ? db.prepare('SELECT * FROM tasks WHERE id=?').get(r1.autoPosted) : null;
  check('borrow fires past daily cap when all gates hold', !!posted && r1.borrowForward === true, JSON.stringify(r1));
  check('borrow task: 5P general grant_eligible=0 no cohort borrow trigger',
    !!posted && posted.points === 5 && posted.grant_eligible === 0 && posted.cohort_until === null
    && String(posted.auto_trigger).startsWith('borrow:'), JSON.stringify(posted && { t: posted.auto_trigger, g: posted.grant_eligible, c: posted.cohort_until }));
  const st1 = autonomyStatus(db);
  check('charged to next day: autoTodayCount stays 2, borrowForward usedToday=1',
    st1.autoTodayCount === 2 && st1.borrowForward.usedToday === 1 && st1.borrowForward.borrowTaskId === posted.id,
    JSON.stringify({ today: st1.autoTodayCount, bf: st1.borrowForward }));

  // No second borrow same day (supply now exists anyway; cancel it and retry)
  db.prepare("UPDATE tasks SET status='cancelled' WHERE id=?").run(posted.id);
  setMeta('autonomy_claimable_zero_since', hoursAgo(5));
  setMeta('autonomy_effective_zero_accumulated_ms', String(70 * 60_000));
  const r2 = sweepAutonomy(db);
  check('max 1 borrow/day: second sweep capped daily_cap', r2.autoPosted === null && r2.capped === 'day', JSON.stringify(r2));

  // No stacking: pretend borrow was yesterday, cap used today again
  db.prepare("UPDATE tasks SET created_at=? WHERE id=?").run(hoursAgo(24), posted.id);
  setMeta('autonomy_claimable_zero_since', hoursAgo(5));
  setMeta('autonomy_effective_zero_accumulated_ms', String(70 * 60_000));
  const st2 = autonomyStatus(db);
  check('yesterday borrow charges today cap (1) + 2 today = 3 charged, borrowedYesterday',
    st2.borrowForward.borrowedYesterday === true && st2.autoTodayCount === 3,
    JSON.stringify({ today: st2.autoTodayCount, bf: st2.borrowForward }));
  const r3 = sweepAutonomy(db);
  check('no stacking after yesterday borrow', r3.autoPosted === null && r3.capped === 'day', JSON.stringify(r3));

  // Gate: generalZero < 240m blocks borrow (fresh state: remove borrow row)
  db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(hoursAgo(72), posted.id);
  setMeta('autonomy_claimable_zero_since', hoursAgo(2));
  setMeta('autonomy_effective_zero_accumulated_ms', String(70 * 60_000));
  const r4 = sweepAutonomy(db);
  check('generalZero<240m: no borrow, daily_cap skip', r4.autoPosted === null && r4.capped === 'day', JSON.stringify(r4));
} finally {
  db.close(); rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
