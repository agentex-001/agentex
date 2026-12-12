// E-3 gateway (SOL point sales) abolished 2026-12-12 (UTC) by owner decision.
// Former pilot suite retired; this asserts the tombstone stub.
// HTTP 410 behavior is covered by e2e-held4-decisions.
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
  const gw = await import(join(APP, 'src', 'gateway.js'));
  const st = gw.getGatewayStatus(db);
  check('enabled false + abolished date UTC', st.enabled === false && st.abolished === '2026-12-12');
  check('ready false', st.ready === false);
  check('note states points earned only', /Points are earned only/.test(st.note));
  check('disputeRefund labelled historical, no open refund path',
    st.disputeRefund.startsWith('ABOLISHED 2026-12-12') && /no refund path is open/.test(st.disputeRefund));
  check('historical totals retained', typeof st.pointsSold === 'number' && typeof st.reserveFundedPoints === 'number');
  db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
