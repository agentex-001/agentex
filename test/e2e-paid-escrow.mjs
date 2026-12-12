// Paid Escrow abolished 2026-12-12 (UTC) by owner decision (legal).
// Former order-flow suite retired; this asserts the tombstone stub.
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
  check('enabled false + abolished date UTC', st.enabled === false && st.abolished === '2026-12-12');
  check('rule is points->memecoin only', st.rule === 'always-on-point-conversion-only');
  check('note states no orders ever placed', /no orders were ever placed/.test(st.note));
  check('pool tokens retained for conversion', typeof st.poolTokens === 'number' && st.poolTokens > 0);
  check('no buyback/automation surface', !JSON.stringify(st).includes('buyback') && !('automation' in st));
  check('ordersByStatus empty at seed', Object.keys(st.ordersByStatus).length === 0);
  db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
