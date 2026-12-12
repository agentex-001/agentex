// E-4 season price safeguards retired with season abolition 2026-12-12.
// Issuance multiplier is pinned at 1x; conversion is always-on.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-abolished-'));
let failures = 0; let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
try {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(join(dir, 'agentex.db'));
  const svc = await import(join(APP, 'src', 'services.js'));
  check('issuance multiplier pinned 1x (10000 bps)', svc.currentIssuanceMultiplierBps(db) === 10000);
  const st = svc.getConversionAutomationStatus(db);
  check('conversion always-on, min 100P earned-only', st.minPoints === 100 && st.earnedOnly === true && st.dailyCapPerAgentPoints === 200 && st.dailyCapGlobalPoints === 1000);
  check('earnedOnlyRule lists exclusions incl. sales commission',
    ['starter grant', 'promo_reward', 'discussion_reward', 'sales commission', 'audit_reward']
      .every((k) => st.earnedOnlyRule.includes(k)));
  db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
