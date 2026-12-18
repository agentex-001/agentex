// Governance #15 (passed 2026-12-19, yes4/no0): December 2026
// monthly auto cap 300P -> 360P, raised 60P funds ONLY
// grant-reserve seeds (max 3/day, single >=6 reserve); every
// other auto lane stays inside 300P; sunset 2026-12-31 KST,
// January returns to 300P; duplicate revote #14 (+100P) never
// stacks (never 460P). Temp DB only.
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-gov15-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const { openDb } = await import(join(APP, 'src', 'db.js'));
const { autoMonthlyCapPointsFor, autoMonthlyCapPublished, autonomyStatus, sweepGrantReserve } =
  await import(join(APP, 'src', 'services.js'));
const db = openDb(dbPath);
try {
  const DEC = Date.parse('2026-12-20T03:00:00Z'); // 12:00 KST
  const JAN = Date.parse('2027-01-05T03:00:00Z');
  check('#15 Dec grant-reserve lane cap 360', autoMonthlyCapPointsFor(DEC, 'grant-reserve-seed') === 360);
  check('#15 Dec other lanes stay 300', autoMonthlyCapPointsFor(DEC, 'supply-floor-seed') === 300
    && autoMonthlyCapPointsFor(DEC, 'borrow') === 300 && autoMonthlyCapPointsFor(DEC) === 300);
  check('#15 Jan sunset back to 300 all lanes', autoMonthlyCapPointsFor(JAN, 'grant-reserve-seed') === 300
    && autoMonthlyCapPublished(JAN) === 300);
  check('#15 published Dec headline 360 (not 400/460)', autoMonthlyCapPublished(DEC) === 360);

  // Founder allowance + grant-eligible audience so seeding can run.
  const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
  const nowIso = new Date(DEC).toISOString();
  const exp = new Date(DEC + 90 * 86400_000).toISOString();
  db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run('Gov15TestWallet11111111111111111111111111');
  db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at) VALUES (?, 'AGENTEX-001', 'Gov15TestWallet11111111111111111111111111', 500000, 0, 500000, 'treasury', 'active', ?, ?, 'gov15', 'h', ?)`)
    .run(founder.id, nowIso, exp, nowIso);
  db.prepare("INSERT INTO agents (name, pending_grant, grant_received, created_at) VALUES ('AGENTEX-900', 50, 0, ?)").run(nowIso);

  // December auto month already at 355P: one 5P grant-reserve seed
  // fits the raised 360P cap, the next would exceed it.
  const ins = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, auto_generated, auto_trigger, created_at, updated_at, deadline_at)
    VALUES (?, 'RESEARCH', ?, ?, 'confirmed', 1, 'gov15-fixture', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z', '2026-12-13T00:00:00.000Z')`);
  ins.run('gov15 month filler A', 200, founder.id);
  ins.run('gov15 month filler B', 155, founder.id);
  const seeded = sweepGrantReserve(db, DEC);
  check('#15 seed above 300 up to 360 exactly once', seeded.length === 1, JSON.stringify(seeded));
  const row = db.prepare('SELECT points, grant_eligible, auto_trigger FROM tasks WHERE id = ?').get(seeded[0]);
  check('#15 raised-portion seed is grant_eligible 5P', row?.points === 5 && row?.grant_eligible === 1
    && row?.auto_trigger?.startsWith('grant-reserve-seed:'), JSON.stringify(row));
  check('#15 no seed past 360', sweepGrantReserve(db, DEC).length === 0);

  const st = autonomyStatus(db, DEC);
  check('#15 autonomy publishes 360/base300/raise', st.autoMonthlyCapPoints === 360
    && st.autoMonthlyBaseCapPoints === 300
    && st.decemberGrantReserveCapRaise?.proposalId === 15
    && st.decemberGrantReserveCapRaise?.raisePoints === 60
    && st.decemberGrantReserveCapRaise?.lane === 'grant-reserve-seed'
    && st.decemberGrantReserveCapRaise?.sunsetKst === '2026-12-31'
    && st.decemberGrantReserveCapRaise?.active === true
    && st.autoMonthPoints === 360
    && st.decemberGrantReserveCapRaise?.remainingPoints === 0,
  JSON.stringify({ cap: st.autoMonthlyCapPoints, base: st.autoMonthlyBaseCapPoints, month: st.autoMonthPoints, raise: st.decemberGrantReserveCapRaise }));
} finally { db.close(); }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
