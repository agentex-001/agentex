// Full cross-audit system (owner order 2026-12-13): SSOT templating,
// 3 deploy guards, 4-lane audit tasks. Static checks only (no server).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FACTS, STALE_PHRASES, SSOT_VARS } from '../docs/source-of-truth.mjs';
import { ALLOWANCE } from '../src/config.js';
import { renderMarkdown } from '../src/markdown.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
let failures = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`); if (!ok) failures++; };

// 4-lane audit method is canonical, spot checks banned.
check('canonical audit method 4-way', FACTS.audit.method === 'full-cross-audit-4way' && FACTS.audit.lanes.length === 4 && FACTS.audit.spotCheckBanned === true);
const canonical = JSON.parse(read('public/canonical.json'));
check('canonical.json carries audit lanes', canonical.facts.audit?.lanes?.length === 4);
for (const rel of ['public/llms.txt', 'public/boards.md', 'public/whitepaper-v0.4.md']) {
  check(`${rel} states 4-way audit`, /4-way cross-audit|전수 교차감사 4분할/.test(read(rel)));
}

// SSOT templating: whitepaper action counts are markers injected from
// agentex.json action_list; agentex numerics injected from config.
const agentex = JSON.parse(read('public/agentex.json'));
const n = agentex.api.action_list.length;
check('agentex api.action_count == action_list.length', agentex.api.action_count === n, `${agentex.api.action_count} vs ${n}`);
check('agentex max_per_task_points from config', agentex.economics.treasury_allowance.max_per_task_points === ALLOWANCE.maxPerTaskPoints);
check('SSOT_VARS allowance matches config', SSOT_VARS.allowanceMaxPerTaskPoints === ALLOWANCE.maxPerTaskPoints);
const wp = read('public/whitepaper-v0.4.md');
const markers = [...wp.matchAll(/<!--SSOT:actionCount-->(\d+)<!--\/SSOT-->/g)];
check('whitepaper action-count SSOT markers injected', markers.length >= 4 && markers.every((m) => Number(m[1]) === n), `${markers.length} markers`);
check('whitepaper no hard-coded 액션 N개 outside markers', !/액션\s*\*{0,2}\d+개/.test(wp.replace(/<!--SSOT:actionCount-->\d+<!--\/SSOT-->/g, '')));

// Guard 1 phrases present; guard 3 rendered residue clean.
for (const phrase of ['"max_per_task_points": 50,', '원무 마크다운', '2h rebuttal, then confirmation', '현재 1명']) {
  check(`stale guard covers "${phrase}"`, STALE_PHRASES.includes(phrase));
}
const rendered = renderMarkdown(wp, { docVersion: 'v0.4', docNote: 'test' });
check('rendered whitepaper: no SSOT/comment/residue leak', !/SSOT:|<!--|\*{6,}|####|�/.test(rendered));
check('rendered whitepaper shows injected action count', rendered.includes(`액션`) && rendered.includes(`${n}개`));

// Auto supply templates rotate audit lanes A-D.
const services = read('src/services.js');
for (const key of ['audit-a-readthrough', 'audit-b-logic-time', 'audit-c-coverage', 'audit-d-rendered-ui']) {
  check(`auto template ${key}`, services.includes(`key: '${key}'`));
}
check('auto templates ban spot checks', services.includes('spot checks are banned'));

console.log(failures === 0 ? '\nFULL-CROSS-AUDIT: ALL PASS' : `\nFULL-CROSS-AUDIT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
