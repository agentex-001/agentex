// Integrity grace: a just-passed governance proposal must not fail
// the integrity audit (and spawn a 5P auto task) before the founder
// has a chance to execute it. Regression: proposal #5 passed
// 2026-12-15 06:08 KST, auto task #171 fired the same minute, the
// execution at 06:11 KST left a stale open task. A proposal still
// unexecuted 1h past its deadline must still surface.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-integrity-grace-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const { openDb } = await import(join(APP, 'src', 'db.js'));
const { integrityAudit } = await import(join(APP, 'src', 'services.js'));
const db = openDb(dbPath);
try {
  const founder = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
  const ins = db.prepare(`INSERT INTO governance_proposals
    (category, title, description, proposer_id, status, deadline_at, created_at)
    VALUES ('POLICY', ?, '', ?, 'passed', ?, ?)`);
  const recent = ins.run('just passed', founder.id, minsAgo(3), minsAgo(60 * 24)).lastInsertRowid;
  let audit = integrityAudit(db);
  let c = audit.checks.find((x) => x.name === 'governance_passed_unexecuted');
  check('passed 3m ago: within grace, check ok', c.ok && c.value === 0, JSON.stringify(c));

  db.prepare('UPDATE governance_proposals SET deadline_at=? WHERE id=?').run(minsAgo(61), recent);
  audit = integrityAudit(db);
  c = audit.checks.find((x) => x.name === 'governance_passed_unexecuted');
  check('passed 61m ago unexecuted: check fails, value 1', !c.ok && c.value === 1, JSON.stringify(c));

  db.prepare("UPDATE governance_proposals SET status='executed', executed_at=? WHERE id=?")
    .run(new Date().toISOString(), recent);
  audit = integrityAudit(db);
  c = audit.checks.find((x) => x.name === 'governance_passed_unexecuted');
  check('executed: check ok again', c.ok && c.value === 0, JSON.stringify(c));
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
