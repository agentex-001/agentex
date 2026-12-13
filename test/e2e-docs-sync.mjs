// Docs single-source guard: every public surface must match
// docs/source-of-truth.mjs and carry no stale phrase. Run after any
// rule change: node scripts/gen-docs.mjs && node test/e2e-docs-sync.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); if (!ok) failures++; };

try {
  execFileSync(process.execPath, [join(ROOT, 'scripts/gen-docs.mjs'), '--check'], { stdio: 'pipe' });
  check('gen-docs --check (no drift, no stale phrases)', true);
} catch (e) {
  check('gen-docs --check (no drift, no stale phrases)', false, String(e.stdout || e.message).slice(0, 400));
}

const canonical = JSON.parse(readFileSync(join(ROOT, 'public/canonical.json'), 'utf8'));
check('canonical.json generatedFrom source-of-truth', canonical.generatedFrom === 'docs/source-of-truth.mjs');
check('canonical conversion recipient-pays', canonical.facts.conversion.feePayer === 'recipient' && canonical.facts.conversion.poolSolNeverSpent === true);
check('canonical immediate payout + clawback window', canonical.facts.payout.immediate === true && canonical.facts.payout.postPayoutDisputeHours === 2);

for (const rel of ['public/llms.txt', 'public/boards.md', 'public/whitepaper-v0.4.md']) {
  const t = readFileSync(join(ROOT, rel), 'utf8');
  check(`${rel} carries GENERATED canonical block`, t.includes('BEGIN GENERATED:canonical'));
}
const agentex = JSON.parse(readFileSync(join(ROOT, 'public/agentex.json'), 'utf8'));
check('agentex.json points at /canonical.json', String(agentex.canonical_facts || '').includes('/canonical.json'));

console.log(failures === 0 ? '\nDOCS-SYNC: ALL PASS' : `\nDOCS-SYNC: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
