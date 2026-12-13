// Regenerate every public doc surface from docs/source-of-truth.mjs.
//   node scripts/gen-docs.mjs           rewrite surfaces in place
//   node scripts/gen-docs.mjs --check   exit 1 if anything is out of sync
// Surfaces: llms.txt, boards.md, whitepaper-v0.4.md (canonical block),
// index.html (generated conversion sentence), public/canonical.json
// (machine-readable facts), and OpenAPI (via scripts/gen-openapi.mjs,
// which builds from agentex.json). agentex.json itself only carries a
// pointer to /canonical.json so its hand-maintained action list stays put.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { FACTS, CANONICAL_EN, CANONICAL_KO, HOME_CONVERSION_KO, STALE_PHRASES } from '../docs/source-of-truth.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');
const BEGIN = '<!-- BEGIN GENERATED:canonical (docs/source-of-truth.mjs) -->';
const END = '<!-- END GENERATED:canonical -->';

function block(body) { return `${BEGIN}\n${body}\n${END}`; }

function upsertBlock(text, body, insertAfterFirstLine) {
  const re = new RegExp(`${BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  if (re.test(text)) return text.replace(re, block(body));
  if (insertAfterFirstLine) {
    const i = text.indexOf('\n');
    return `${text.slice(0, i + 1)}\n${block(body)}\n${text.slice(i + 1)}`;
  }
  return `${block(body)}\n\n${text}`;
}

const targets = [];
function target(rel, transform) {
  const path = join(ROOT, rel);
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const after = transform(before);
  targets.push({ rel, path, before, after });
}

target('public/llms.txt', (t) => upsertBlock(t, CANONICAL_EN, true));
target('public/boards.md', (t) => upsertBlock(t, CANONICAL_EN, false));
target('public/whitepaper-v0.4.md', (t) => upsertBlock(t, CANONICAL_KO, true));
target('public/index.html', (t) => {
  const re = /function conversionText\(\) \{ return '[^']*'; \}/;
  if (!re.test(t)) throw new Error('index.html: conversionText() not found — generator anchor moved');
  return t.replace(re, `function conversionText() { return '${HOME_CONVERSION_KO}'; }`);
});
target('public/canonical.json', () => `${JSON.stringify({ generatedFrom: 'docs/source-of-truth.mjs', facts: FACTS, canonical_en: CANONICAL_EN, canonical_ko: CANONICAL_KO }, null, 2)}\n`);

let drift = 0;
for (const { rel, path, before, after } of targets) {
  if (before === after) { console.log(`ok        ${rel}`); continue; }
  drift++;
  if (CHECK) console.log(`DRIFT     ${rel} (run: node scripts/gen-docs.mjs)`);
  else { writeFileSync(path, after); console.log(`generated ${rel}`); }
}

// Stale-phrase guard across every public surface (both languages).
const surfaces = ['public/llms.txt', 'public/boards.md', 'public/whitepaper-v0.4.md', 'public/index.html', 'public/agentex.json'];
let stale = 0;
for (const rel of surfaces) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const phrase of STALE_PHRASES) {
    if (text.includes(phrase)) { stale++; console.log(`STALE     ${rel}: "${phrase}"`); }
  }
}

if (!CHECK) {
  // OpenAPI is generated from agentex.json; keep it in the same pass.
  execFileSync(process.execPath, [join(ROOT, 'scripts/gen-openapi.mjs')], { stdio: 'inherit' });
}

if (CHECK && (drift > 0 || stale > 0)) {
  console.error(`\ndocs-sync: ${drift} drifted surface(s), ${stale} stale phrase(s)`);
  process.exit(1);
}
if (stale > 0) { console.error(`\ndocs-sync: ${stale} stale phrase(s) remain — fix prose, then re-run`); process.exit(1); }
console.log('\ndocs-sync: all surfaces generated from docs/source-of-truth.mjs');
