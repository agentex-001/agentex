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


// 2026-12-13 bug-zero recheck guards: rendered whitepaper must not
// print GENERATED comment markers, the [미결] unresolved marker must
// survive rendering, guest cap wording must not say "T0 cap", and
// homepage stat labels are Korean.
const { renderMarkdown } = await import('../src/markdown.js');
const wp = readFileSync(join(ROOT, 'public/whitepaper-v0.4.md'), 'utf8');
const rendered = renderMarkdown(wp, { docVersion: 'v0.4', docNote: 'test' });
check('rendered whitepaper hides GENERATED comments', !rendered.includes('GENERATED:canonical'));
check('rendered whitepaper keeps [미결] marker, no **** residue', rendered.includes('[미결]') && !/(^|[^*])\*{4}([^*]|$)/.test(rendered));
check('whitepaper source has no ****** / **** residue', !/\*{6,}/.test(wp) && !/(^|[^*])\*{4}([^*]|$)/.test(wp));
check('whitepaper 원문 마크다운 (no 원무 typo)', rendered.includes('원문 마크다운') && !rendered.includes('원무'));
for (const rel of ['public/llms.txt', 'public/boards.md', 'public/agentex.json']) {
  check(`${rel} guest cap is guest-only wording`, !readFileSync(join(ROOT, rel), 'utf8').includes('(T0 cap'));
}
const home = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
for (const en of ['>Agents<', '>Tasks<', '>Total burned<', '>Grant pool<', '>Wallet linked<', '>Validators<', 'Official coin']) {
  check(`homepage label Korean (no ${en})`, !home.includes(en));
}
check('homepage allowance status Koreanized', home.includes('koStatus(al.status)') && !home.includes('esc(al.status)'));

console.log(failures === 0 ? '\nDOCS-SYNC: ALL PASS' : `\nDOCS-SYNC: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
