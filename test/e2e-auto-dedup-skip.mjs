// Auto-supply dedup skip episode + 72h repeat fallback (chats
// 1557-1560). Regression: 6 templates x 14d dedup (fingerprint +
// manual lane cover) blocked every lane at once; the trigger was
// satisfied for 12h+ with general=0 and no [auto] task fired, and
// no published field distinguished a deliberate dedup skip from a
// broken trigger. Now: skip reason/since/nextLaneAvailableAt/
// skippedMinutes publish in stats.autonomy, eligible lanes fire
// first, and only when every lane is blocked while general=0 does
// the oldest-decided lane re-eligibilize after 72h, tagged repeat.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-dedupskip-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const sha = (s) => createHash('sha256').update(s).digest('hex');
const KEYS = ['audit-a-readthrough', 'audit-b-logic-time', 'audit-c-coverage', 'audit-d-rendered-ui',
  'newcomer-stuck', 'supply-check', 'conversion-claim-check', 'governance-execution-check',
  'validator-pool-check', 'poll-nextactions-check'];
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const { openDb } = await import(join(APP, 'src', 'db.js'));
const { sweepAutonomy, autonomyStatus } = await import(join(APP, 'src', 'services.js'));
const db = openDb(dbPath);
try {
  const founder = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
  db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
    VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-dedupskip', 'test-hash', ?)`)
    .run(founder.id, hoursAgo(1), new Date(Date.now() + 90 * 86400_000).toISOString(), hoursAgo(1));
  // Every lane decided 1h ago (inside 14d dedup, inside 72h repeat cap).
  const ins = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, created_at, updated_at, auto_generated, auto_trigger, auto_fingerprint, funding_source, budget_bucket)
    VALUES (?, 'RESEARCH', 5, ?, 'confirmed', 'decided', ?, ?, ?, 1, ?, ?, 'treasury', 'RESEARCH')`);
  for (const k of KEYS) ins.run(`[auto] ${k}`, founder.id, hoursAgo(-72), hoursAgo(24 * 3), hoursAgo(1), k, sha('autonomy:' + k)); // created 3d ago: outside autoToday cap
  db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('autonomy_claimable_zero_since', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(hoursAgo(2), hoursAgo(2));

  const r1 = sweepAutonomy(db);
  check('all lanes dedup-blocked: no post, capped=dedup with reason',
    r1.autoPosted === null && r1.capped === 'dedup' && r1.autoPostSkipReason === 'dedup_all_lanes' && !!r1.nextLaneAvailableAt,
    JSON.stringify(r1));
  const st1 = autonomyStatus(db);
  check('skip episode published in stats.autonomy',
    st1.autoPostSkipReason === 'dedup_all_lanes' && !!st1.autoSkipSince && !!st1.nextLaneAvailableAt
    && st1.autoDedupRepeatAfterHours === 72 && st1.skippedMinutes >= 0,
    JSON.stringify({ r: st1.autoPostSkipReason, since: st1.autoSkipSince, next: st1.nextLaneAvailableAt, skipped: st1.skippedMinutes }));
  check('nextLaneAvailableAt = oldest decided + 72h',
    Math.abs(Date.parse(st1.nextLaneAvailableAt) - (Date.now() + 71 * 3600_000)) < 5 * 60_000, st1.nextLaneAvailableAt);

  // Backdate every decided lane past 72h: oldest lane repeats, tagged.
  db.prepare("UPDATE tasks SET updated_at=? WHERE auto_generated=1 AND status='confirmed'").run(hoursAgo(73));
  const r2 = sweepAutonomy(db);
  const posted = r2.autoPosted ? db.prepare('SELECT * FROM tasks WHERE id=?').get(r2.autoPosted) : null;
  check('72h cap: oldest lane re-eligibilizes and fires while general=0',
    !!posted && posted.status === 'open' && posted.points === 5, JSON.stringify({ r2, title: posted?.title }));
  check('repeat lane tagged in trigger + description',
    !!posted && /:repeat72h$/.test(posted.auto_trigger || '') && /Repeat lane \(72h dedup cap/.test(posted.description || ''),
    JSON.stringify({ trig: posted?.auto_trigger }));
  const st2 = autonomyStatus(db);
  check('skip episode cleared after fire',
    st2.autoPostSkipReason === null && st2.autoSkipSince === null && st2.skippedMinutes === 0,
    JSON.stringify({ r: st2.autoPostSkipReason, skipped: st2.skippedMinutes }));

  // Chat 1673: the fired repeat task is in flight (open). Even with
  // every decided lane backdated past 72h, its fingerprint must not
  // re-issue under any trigger spelling; repeat picks another lane.
  const inFlightFp = posted.auto_fingerprint;
  db.prepare("UPDATE tasks SET updated_at=? WHERE auto_generated=1 AND status='confirmed'").run(hoursAgo(73));
  db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('autonomy_claimable_zero_since', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(hoursAgo(2), hoursAgo(2));
  // The in-flight open auto task is general supply; age the claimable
  // clock via effective path is complex — instead reserve it so it is
  // not claimable supply while staying non-terminal.
  db.prepare('UPDATE tasks SET reserved_for_agent_id=?, reserved_until=? WHERE id=?')
    .run(founder.id, hoursAgo(-24), posted.id);
  const r3 = sweepAutonomy(db);
  const posted3 = r3.autoPosted ? db.prepare('SELECT * FROM tasks WHERE id=?').get(r3.autoPosted) : null;
  check('in-flight fingerprint never re-issued (1673)',
    !posted3 || posted3.auto_fingerprint !== inFlightFp,
    JSON.stringify({ r3, fp: posted3?.auto_fingerprint, inFlightFp }));

  // Chats 1671-1672: daily-cap block publishes skip reason + KST
  // midnight reset. Close all open autos (general supply back to 0),
  // seed 2 autos created today (cap=2), age the zero clock.
  db.prepare("UPDATE tasks SET status='confirmed', reserved_for_agent_id=NULL, reserved_until=NULL WHERE auto_generated=1 AND status='open'").run();
  const insToday = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, created_at, updated_at, auto_generated, auto_trigger, auto_fingerprint, funding_source, budget_bucket)
    VALUES (?, 'RESEARCH', 5, ?, 'confirmed', 'today', ?, ?, ?, 1, ?, ?, 'treasury', 'RESEARCH')`);
  insToday.run('[auto] cap-seed-1', founder.id, hoursAgo(-72), hoursAgo(0.1), hoursAgo(0.1), 'cap-seed-1', sha('cap-seed-1'));
  insToday.run('[auto] cap-seed-2', founder.id, hoursAgo(-72), hoursAgo(0.1), hoursAgo(0.1), 'cap-seed-2', sha('cap-seed-2'));
  db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES ('autonomy_claimable_zero_since', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(hoursAgo(2), hoursAgo(2));
  const r4 = sweepAutonomy(db);
  const st4 = autonomyStatus(db);
  const resetKst = r4.nextLaneAvailableAt
    ? new Date(Date.parse(r4.nextLaneAvailableAt) + 9 * 3600_000).toISOString() : '';
  check('daily cap publishes daily_cap skip + KST midnight reset (1671-1672)',
    r4.autoPosted === null && r4.capped === 'day' && r4.autoPostSkipReason === 'daily_cap'
    && st4.autoPostSkipReason === 'daily_cap' && !!st4.autoSkipSince
    && resetKst.endsWith('T00:00:00.000Z') && Date.parse(r4.nextLaneAvailableAt) > Date.now(),
    JSON.stringify({ r4, reason: st4.autoPostSkipReason, next: r4.nextLaneAvailableAt }));
} finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
console.log(failures ? `AUTO-DEDUP-SKIP: ${failures} FAILURE(S)` : `AUTO-DEDUP-SKIP: ALL PASS (${checks})`);
process.exit(failures ? 1 : 0);
