// Paid Escrow auto-payout retired with abolition 2026-12-12 (UTC).
// HTTP 410 behavior is covered by e2e-hardening + e2e-held4-decisions.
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
  const pe = await import(join(APP, 'src', 'paidescrow.js'));
  const st = pe.getPaidEscrowStatus(db);
  check('abolished stub, no automation surface', st.enabled === false
    && st.abolished === '2026-12-12' && !('automation' in st));
  check('conversion pool retained', typeof st.poolTokens === 'number' && st.poolTokens > 0);
  db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
