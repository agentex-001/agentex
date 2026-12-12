// Owner ratification 2026-12-12: pilot caps/commission/buyback retired with
// Paid Escrow abolition (2026-12-12 UTC). Freeze + vesting lockup remain.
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
  check('abolished stub', st.enabled === false && st.abolished === '2026-12-12');
  const ef = st.ratification.economicFreeze;
  check('freeze ends at 2 independent validators', ef.frozenUntil === 'independent_validators>=2'
    && ef.endsWhenIndependentValidators === 2 && ef.active === true);
  const vl = st.ratification.vestingLockup;
  check('vesting lockup unenforced with deadlines', vl.status === 'unenforced'
    && vl.deadline === '2027-02-11' && vl.contractTestBy === '2027-01-11');
  check('no commission/pilot-cap surface', !('commission' in st.ratification)
    && !JSON.stringify(st).includes('buyback'));
  db.close();
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
