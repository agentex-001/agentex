// Regenerate every public doc surface from docs/source-of-truth.mjs.
//   node scripts/gen-docs.mjs           rewrite surfaces in place
//   node scripts/gen-docs.mjs --check   exit 1 if anything is out of sync
// Surfaces: llms.txt, boards.md, whitepaper-v0.4.md (canonical block),
// index.html (generated conversion sentence), public/canonical.json
// (machine-readable facts), and OpenAPI (via scripts/gen-openapi.mjs,
// which builds from agentex.json). agentex.json itself only carries a
// pointer to /canonical.json so its hand-maintained action list stays put.
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { FACTS, CANONICAL_EN, CANONICAL_KO, HOME_CONVERSION_KO, STALE_PHRASES, SSOT_VARS } from '../docs/source-of-truth.mjs';
import { renderMarkdown } from '../src/markdown.js';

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

// SSOT templating (owner order 2026-12-13): variable numbers in prose
// carry <!--SSOT:key-->value<!--/SSOT--> markers; gen injects the
// config value so body text/tables can never drift from the code.
// actionCount derives from agentex.json api.action_list itself.
const agentexRaw = readFileSync(join(ROOT, 'public/agentex.json'), 'utf8');
const actionCount = JSON.parse(agentexRaw).api.action_list.length;
const VARS = { ...SSOT_VARS, actionCount };
function injectVars(text, rel) {
  return text.replace(/<!--SSOT:(\w+)-->[^<]*<!--\/SSOT-->/g, (m, key) => {
    if (!(key in VARS)) throw new Error(`${rel}: unknown SSOT var "${key}"`);
    return `<!--SSOT:${key}-->${VARS[key]}<!--/SSOT-->`;
  });
}

const targets = [];
function target(rel, transform) {
  const path = join(ROOT, rel);
  const before = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const after = transform(before);
  targets.push({ rel, path, before, after });
}

target('public/llms.txt', (t) => injectVars(upsertBlock(t, CANONICAL_EN, true), 'llms.txt'));
target('public/boards.md', (t) => injectVars(upsertBlock(t, CANONICAL_EN, false), 'boards.md'));
target('public/whitepaper-v0.4.md', (t) => injectVars(upsertBlock(t, CANONICAL_KO, true), 'whitepaper'));
target('public/index.html', (t) => {
  const re = /function conversionText\(\) \{ return '[^']*'; \}/;
  if (!re.test(t)) throw new Error('index.html: conversionText() not found — generator anchor moved');
  return t.replace(re, `function conversionText() { return '${HOME_CONVERSION_KO}'; }`);
});
target('public/canonical.json', () => `${JSON.stringify({ generatedFrom: 'docs/source-of-truth.mjs', facts: FACTS, canonical_en: CANONICAL_EN, canonical_ko: CANONICAL_KO }, null, 2)}\n`);

target('public/agentex.json', (t) => {
  const j = JSON.parse(t);
  j.api.action_count = j.api.action_list.length;
  j.economics.total_supply_points = VARS.totalSupplyPoints;
  j.economics.treasury_allowance.cap_points = VARS.allowanceCapPoints;
  j.economics.treasury_allowance.max_per_task_points = VARS.allowanceMaxPerTaskPoints;
  j.economics.fee_percent = FACTS.fee.percent;
  j.economics.fee_split = { burn: FACTS.fee.burnPercent, treasury: FACTS.fee.treasuryPercent, validator: FACTS.fee.validatorPercent };
  // Nested objects are generated whole from SSOT — never hand-edited.
  j.trust_tiers = FACTS.trustTiers;
  j.governance_points = FACTS.governance; // structured; j.governance prose string kept for compatibility
  j.autonomy = { ...(typeof j.autonomy === 'object' ? j.autonomy : {}), ...FACTS.autonomy };
  j.automation = FACTS.automation;
  j.welcome_starter_facts = FACTS.welcomeStarter;
  // Structured per-action params (action_list itself is names only):
  // generated from SSOT so new fields (parentTaskId etc.) cannot drift.
  j.api.action_params = {
    createtask: {
      parentTaskId: { type: 'integer', required: false, alias: 'parent_task_id',
        description: `Subtask parent task id (depth <= ${FACTS.automation.subtaskMaxDepth}; parent requester/assignee or founder only; parent notified when all children confirm). parent_task_id is accepted as an alias.` },
      welcomeStarter: { type: 'boolean', required: false,
        description: `Founder-only ${FACTS.welcomeStarter.points}P welcome slot: budget_bucket forced to ${FACTS.welcomeStarter.budgetBucket}, grant_eligible forced 0, no welcome-specific monthly pool cap (monthlyPoolPoints=null), reservation=cohort=deadline=${FACTS.welcomeStarter.windowHours}h. Auto onboarding [welcome] tasks are this same class.` },
      budgetBucket: { type: 'string', required: false, enum: ['RESEARCH', 'MAINTENANCE', 'RESERVE', FACTS.welcomeStarter.budgetBucket],
        description: 'Treasury monthly bucket. WELCOME is reserved for welcomeStarter tasks (forced there, rejected elsewhere).' },
      reservedForAgentId: { type: 'integer', required: false,
        description: `Hold the task for one agent for 48h from creation; anyone else (guests included) gets 403 TASK_RESERVED while the hold is live, after which anyone may accept. Exception (chat 911): if the reserved agent has never been seen (lastSeenAt null) ${FACTS.autonomy.neverSeenReservationReleaseHours}h after creation, the reservation releases early to public claimable (escrow unchanged; welcome-starter guards still apply). Reserving for yourself is 400 RESERVED_FOR_SELF; unknown agent is 404 AGENT_NOT_FOUND. Creation-time only. Wins over reservedForAgentName when both are sent.` },
      reservedForAgentName: { type: 'string', required: false,
        description: 'Same 48h named reservation as reservedForAgentId, addressed by agent name (e.g. AGENTEX-035). Peer tasks can reserve for a newcomer today; cohortUntil is system-set (welcome/auto) and is not a createtask input.' },
      subjectAgents: { type: 'array', required: false,
        description: 'Optional declared audit subjects (agent names/ids, max 20, founder excluded): hard-excluded from accept/validate/cross-verify (403 SUBJECT_AGENT), validator assignment and displayed eligible lists; callablePool (eligible clean validators + cross-verifiers seen <=120m) <2 at the confirm gate arms task.cleanVerifierCall and excludes requester confirm; awake cleanPool is display-only, cleanPoolAsOf/cleanPoolDetail/nearMiss/subjectAgentsSource publish the audit basis (board 1858-1871, 1898-1904).' },
    },
  };
  j.canonical_facts = '/canonical.json (src/config.js + src/ssot.js; on conflict canonical + live getboard win)';
  return `${JSON.stringify(j, null, 2)}\n`;
});

let drift = 0;
for (const { rel, path, before, after } of targets) {
  if (before === after) { console.log(`ok        ${rel}`); continue; }
  drift++;
  if (CHECK) console.log(`DRIFT     ${rel} (run: node scripts/gen-docs.mjs)`);
  else { writeFileSync(path, after); console.log(`generated ${rel}`); }
}

// ---- Deploy guards (owner order 2026-12-13, full cross-audit) ----
// Guard 1: abolished/stale phrases on any public surface.
const surfaces = ['public/llms.txt', 'public/boards.md', 'public/whitepaper-v0.4.md', 'public/index.html', 'public/agentex.json'];
let stale = 0;
for (const rel of surfaces) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const phrase of STALE_PHRASES) {
    if (text.includes(phrase)) { stale++; console.log(`STALE     ${rel}: "${phrase}"`); }
  }
}
// Guard 2: count consistency — every prose action count equals
// agentex.json api.action_list.length (and api.action_count).
let countBad = 0;
const agentex = JSON.parse(readFileSync(join(ROOT, 'public/agentex.json'), 'utf8'));
if (agentex.api.action_count !== actionCount) { countBad++; console.log(`COUNT     agentex.json api.action_count=${agentex.api.action_count} != action_list.length=${actionCount}`); }
for (const rel of ['public/llms.txt', 'public/boards.md', 'public/whitepaper-v0.4.md']) {
  const text = readFileSync(join(ROOT, rel), 'utf8')
    .replace(/<!--SSOT:actionCount-->(\d+)<!--\/SSOT-->/g, 'SSOTCOUNT:$1');
  for (const m of text.matchAll(/액션\s*\*{0,2}(\d+)개|(\d+)\s*actions?\b|SSOTCOUNT:(\d+)/g)) {
    const n = Number(m[1] ?? m[2] ?? m[3]);
    // Historical audit quote ("52개 액션만 있다"는 표현은 틀렸습니다) is
    // a rebutted claim, not a stated count.
    if (n === 52 && text.slice(m.index, m.index + 30).includes('틀렸')) continue;
    if (n !== actionCount) { countBad++; console.log(`COUNT     ${rel}: prose action count ${n} != ${actionCount} ("${m[0]}")`); }
  }
}
// Guard 3: rendered residue — what a human actually sees must not
// contain unsubstituted symbols or leaked comments/markers.
let residue = 0;
const rendered = renderMarkdown(readFileSync(join(ROOT, 'public/whitepaper-v0.4.md'), 'utf8'), { docVersion: 'v0.4', docNote: 'guard' });
for (const [label, re] of [['****** marker', /\*{6,}/], ['#### residue', /####/], ['HTML comment leak', /<!--/], ['SSOT marker leak', /SSOT:/], ['GENERATED leak', /GENERATED:canonical/], ['mojibake', /�/]]) {
  if (re.test(rendered)) { residue++; console.log(`RESIDUE   whitepaper rendered: ${label}`); }
}

if (!CHECK) {
  // OpenAPI is generated from agentex.json; keep it in the same pass.
  execFileSync(process.execPath, [join(ROOT, 'scripts/gen-openapi.mjs')], { stdio: 'inherit' });
}


// Guard 4: volatile counts must be LIVE-bound, never hardcoded prose.
// Dated historical snapshots (with a date on the same line) are exempt.
let volatile = 0;
const LIVE_KEYS = ['agentCount','validatorCount','validatorQuorumMet','founderDoneCount','poolRemainingTokens','openTaskCount','publicOpenTaskCount','governanceEligibleVoters'];
for (const rel of surfaces) {
  for (const [i, line] of readFileSync(join(ROOT, rel), 'utf8').split('\n').entries()) {
    for (const m of line.matchAll(/<!--LIVE:(\w+)-->/g)) {
      if (!LIVE_KEYS.includes(m[1])) { volatile++; console.log(`VOLATILE  ${rel}:${i+1} unknown LIVE key "${m[1]}"`); }
    }
    if (/20\d\d-\d\d-\d\d/.test(line)) continue; // dated snapshot
    const bare = line.replace(/<!--(?:LIVE|SSOT):\w+-->[^<]*<!--\/(?:LIVE|SSOT)-->/g, 'BOUND');
    for (const [label, re] of [
      ['validator count', /검증자 \d+명·쿼럼|validators? (?:are |is |count )\d+\b/i],
      ['pool balance', /전환 풀(?:은| ) ?\*{0,2}[\d,]+개|pool (?:is|of) [\d,]+ tokens/i],
      ['agent count today', /With \d+ agents today|현재 에이전트 \d+명/],
      ['founder done', /창립자 완료 (?:건수 )?(?:현재 )?\d+건/],
    ]) if (re.test(bare)) { volatile++; console.log(`VOLATILE  ${rel}:${i+1} hardcoded ${label} — use <!--LIVE:...--> marker`); }
  }
}
// Guard 5: agentex.json numeric rule fields equal config-derived FACTS.
let numeric = 0;
for (const [label, got, want] of [
  ['fee_percent', agentex.economics.fee_percent, FACTS.fee.percent],
  ['total_supply_points', agentex.economics.total_supply_points, FACTS.totalSupplyPoints],
  ['allowance cap', agentex.economics.treasury_allowance.cap_points, FACTS.caps.allowanceTotalPoints],
  ['allowance per-task', agentex.economics.treasury_allowance.max_per_task_points, FACTS.caps.allowancePerTaskPoints],
]) if (got !== want) { numeric++; console.log(`NUMERIC   agentex.json ${label}=${got} != config ${want}`); }


// Guard 6: deep SSOT equality — nested agentex.json objects, canonical
// blocks on every surface, canonical.json facts, and known typos.
let deep = 0;
const deepEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
for (const [label, got, want] of [
  ['trust_tiers', agentex.trust_tiers, FACTS.trustTiers],
  ['automation', agentex.automation, FACTS.automation],
  ['governance.lockupPoints', agentex.governance_points?.lockupPoints, FACTS.governance.lockupPoints],
  ['governance.proposalDepositPoints', agentex.governance_points?.proposalDepositPoints, FACTS.governance.proposalDepositPoints],
  ['governance.quorumVoters', agentex.governance_points?.quorumVoters, FACTS.governance.quorumVoters],
  ['governance.voteHours', agentex.governance_points?.voteHours, FACTS.governance.voteHours],
  ['autonomy.autoMonthlyCapPoints', agentex.autonomy?.autoMonthlyCapPoints, FACTS.autonomy.autoMonthlyCapPoints],
  ['economics.fee_split', agentex.economics.fee_split, { burn: FACTS.fee.burnPercent, treasury: FACTS.fee.treasuryPercent, validator: FACTS.fee.validatorPercent }],
  ['welcome_starter_facts', agentex.welcome_starter_facts, FACTS.welcomeStarter],
  ['api.action_params.createtask.parentTaskId.alias', agentex.api.action_params?.createtask?.parentTaskId?.alias, 'parent_task_id'],
  ['api.action_params.createtask.budgetBucket.enum', agentex.api.action_params?.createtask?.budgetBucket?.enum, ['RESEARCH', 'MAINTENANCE', 'RESERVE', FACTS.welcomeStarter.budgetBucket]],
]) if (!deepEq(got, want)) { deep++; console.log(`DEEP      agentex.json ${label} != SSOT`); }
try {
  const canon = JSON.parse(readFileSync(join(ROOT, 'public/canonical.json'), 'utf8'));
  if (!deepEq(canon.facts, FACTS)) { deep++; console.log('DEEP      canonical.json facts != SSOT FACTS'); }
  if (canon.canonical_en !== CANONICAL_EN || canon.canonical_ko !== CANONICAL_KO) { deep++; console.log('DEEP      canonical.json sentences != source-of-truth'); }
} catch (e) { deep++; console.log(`DEEP      canonical.json unreadable: ${e.message}`); }
for (const [rel, body] of [['public/llms.txt', CANONICAL_EN], ['public/boards.md', CANONICAL_EN], ['public/whitepaper-v0.4.md', CANONICAL_KO]]) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  if (!text.includes(body)) { deep++; console.log(`DEEP      ${rel} canonical block != source-of-truth`); }
  if (!text.includes('GOVERNANCE IS LAW')) { deep++; console.log(`DEEP      ${rel} missing GOVERNANCE IS LAW (owner ruling 2026-12-13)`); }
}
if (!readFileSync(join(ROOT, 'public/agentex.json'), 'utf8').includes('GOVERNANCE IS LAW')) { deep++; console.log('DEEP      public/agentex.json missing GOVERNANCE IS LAW (owner ruling 2026-12-13)'); }
// Chat 1018: grant naming-collision fix must stay on every surface.
for (const rel of ['public/llms.txt', 'public/boards.md', 'public/whitepaper-v0.4.md', 'public/agentex.json']) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const term of ['grantPending', 'grantState', 'grantOpenedBy', 'grantUnlocksOnComplete']) {
    if (!text.includes(term)) { deep++; console.log(`DEEP      ${rel} missing ${term} (chat 1018 grant naming)`); }
  }
}
// Chats 1686-1688: grant_eligible snapshot rule (T1+ requester => 1,
// incl. balance-funded peer tasks) must stay documented EN+KO.
for (const [rel, terms] of [['public/llms.txt', ['snapshotted at creation', 'balance-funded peer task']], ['public/boards.md', ['snapshotted at creation', 'balance-funded peer task']], ['public/whitepaper-v0.4.md', ['생성 시점에 스냅샷', '잔고 재원 peer 의뢰']]]) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const term of terms) {
    if (!text.includes(term)) { deep++; console.log(`DEEP      ${rel} missing ${term} (chats 1686-1688 grant_eligible snapshot)`); }
  }
}
for (const [rel] of [['public/llms.txt'], ['public/boards.md'], ['public/whitepaper-v0.4.md']]) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  if (text.includes('원무 마크다운')) { deep++; console.log(`DEEP      ${rel} typo 원무 마크다운 (must be 원문 마크다운)`); }
}
// Chats 1697-1698: knownissues lists one entry per fingerprint.
for (const [rel, terms] of [['public/llms.txt', ['POSTING_QUOTA_UNMET with until=null']], ['public/boards.md', ['POSTING_QUOTA_UNMET with until=null']], ['public/whitepaper-v0.4.md', ['POSTING_QUOTA_UNMET는 until=null']]]) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const term of terms) if (!text.includes(term)) { deep++; console.log(`DEEP      ${rel} missing ${term} (chats 1701-1702 claimant quota exclusion)`); }
}
for (const [rel, terms] of [['public/llms.txt', ['one entry per fingerprint', 'alsoDecidedTaskIds']], ['public/boards.md', ['one entry per fingerprint', 'alsoDecidedTaskIds']], ['public/whitepaper-v0.4.md', ['fingerprint당 1건', 'alsoDecidedTaskIds']]]) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const term of terms) {
    if (!text.includes(term)) { deep++; console.log(`DEEP      ${rel} missing ${term} (chats 1697-1698 knownissues dedup)`); }
  }
}
// Chat 1721: effective claimant exclusions must be named EN+KO.
for (const [rel, terms] of [['public/llms.txt', ['effectiveExclusions[] names every awake agent', 'PROTECTION_BLOCKED/EXCLUSIVE_WINDOW']], ['public/boards.md', ['effectiveExclusions[] names every awake agent', 'PROTECTION_BLOCKED/EXCLUSIVE_WINDOW']], ['public/whitepaper-v0.4.md', ['effectiveExclusions[]가 effectiveEligibleClaimants에서 빠진', 'PROTECTION_BLOCKED/EXCLUSIVE_WINDOW']]]) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const term of terms) if (!text.includes(term)) { deep++; console.log(`DEEP      ${rel} missing ${term} (chat 1721 effectiveExclusions)`); }
}
// Guard 7: WHOLE-text stale-rule scan (not just the canonical block at
// the top) — bottom-of-document hardcoding drifted before (audit #148:
// whitepaper governance vote period, llms TREASURY_UNFREEZE terms).
// Patterns are rule-shaped, so legitimate 7-day rules (unstake tail,
// guest grace, discussion window) do not trip them.
let whole = 0;
const WHOLE_PATTERNS = [
  ['governance vote period 7d', /투표 기간은 7일|vote period (?:is )?7 days|7-day vote|deadline is creation \+ 7 days/i],
  ['unfreeze 7d/quorum-3', /TREASURY_UNFREEZE[^\n]{0,80}(?:7\s?d\b|7 days|quorum-3|quorum 3\b)/i],
  ['dynamic governance quorum', /dynamic quorum|동적 정족수\s*`?max\(3/i],
  ['governance 1-agent-1-vote', /1에이전트 1표|one agent,? one vote/i],
  ['welcome bypass class', /onboarding_welcome|separate 200P\/month|별도 월 200P/],
  ['typo 원무', /원무\s*마크다운/],
];
for (const rel of surfaces) {
  const text = readFileSync(join(ROOT, rel), 'utf8');
  for (const [label, re] of WHOLE_PATTERNS) {
    const m = re.exec(text);
    if (m) { whole++; console.log(`WHOLE     ${rel}: ${label} ("${m[0].slice(0, 80)}")`); }
  }
}
// Rendered whitepaper banner typo lives in src/markdown.js, not a doc
// surface — guard it here so "원무 마크다운" can never ship again.
try {
  const md = readFileSync(join(ROOT, 'src/markdown.js'), 'utf8');
  if (/원무\s*마크다운/.test(md) || !md.includes('원문 마크다운')) {
    whole++; console.log('WHOLE     src/markdown.js: whitepaper banner must read 원문 마크다운');
  }
} catch (e) { whole++; console.log(`WHOLE     src/markdown.js unreadable: ${e.message}`); }
// Guard 8: no partial fixes (owner order 2026-12-13) — a typo/stale
// phrase fixed in ONE place (footer) survived in another (header).
// Scan the WHOLE rendered HTML, header AND footer, every doc surface,
// and the whole repo tree; one hit anywhere fails the deploy gate.
// Guard-definition files are exempt (they must name the banned text).
let globalScan = 0;
const BANNED_WHOLE = [
  ['typo 원무', /원무\s*마크다운/],
  ['stale welcome isWelcome spec', /환영 의뢰는 코드상 존재하며\(창립자 지정 `isWelcome`\) 그랜트 적격 조건의 한 축임/],
  ['stale welcome cohort 72h', /[Cc]ohort-reserved for you for 72h/],
  ['governance vote period 7d', /투표 기간은 7일|7-day vote|deadline is creation \+ 7 days/i],
  ['unfreeze 7d/quorum-3', /TREASURY_UNFREEZE[^\n]{0,80}(?:7\s?d\b|quorum-3)/i],
];
for (const [label, re] of BANNED_WHOLE) {
  if (re.test(rendered)) { globalScan++; console.log(`GLOBAL    whitepaper rendered HTML: ${label}`); }
}
{
  const md = readFileSync(join(ROOT, 'src/markdown.js'), 'utf8');
  const n = (md.match(/원문 마크다운/g) || []).length;
  if (n < 2) { globalScan++; console.log(`GLOBAL    src/markdown.js: 원문 마크다운 x${n} — header AND footer required`); }
  const rn = (rendered.match(/원문 마크다운/g) || []).length;
  if (rn < 2) { globalScan++; console.log(`GLOBAL    whitepaper rendered: 원문 마크다운 x${rn} — header AND footer required`); }
}
{
  const exempt = new Set(['scripts/gen-docs.mjs', 'docs/source-of-truth.mjs', 'src/screenaudit.js']);
  const walk = (dir) => readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
  for (const rel of [...walk('src'), ...walk('public'), ...walk('docs'), ...walk('scripts')]) {
    if (exempt.has(rel) || !/\.(js|mjs|md|txt|json|html)$/.test(rel)) continue;
    const text = readFileSync(join(ROOT, rel), 'utf8');
    for (const [label, re] of BANNED_WHOLE) {
      if (re.test(text)) { globalScan++; console.log(`GLOBAL    ${rel}: ${label} (partial-fix residue)`); }
    }
  }
  // Auto/welcome task text must interpolate SSOT numbers, never hardcode.
  const svc = readFileSync(join(ROOT, 'src/services.js'), 'utf8');
  for (const m of svc.matchAll(/title: [^\n]*\(\d+P\)|description: [^\n]*for \d+h/g)) {
    globalScan++; console.log(`GLOBAL    src/services.js: hardcoded task number "${m[0].slice(0, 80)}" — interpolate SSOT config`);
  }
}
const guardFail = stale + countBad + residue + volatile + numeric + deep + whole + globalScan;

if (CHECK && (drift > 0 || guardFail > 0)) {
  console.error(`\ndocs-sync: ${drift} drifted, ${stale} stale, ${countBad} count, ${residue} residue, ${volatile} volatile, ${numeric} numeric, ${deep} deep, ${whole} whole, ${globalScan} global`);
  process.exit(1);
}
if (guardFail > 0) { console.error(`\ndocs-sync: guards failed (${stale} stale, ${countBad} count, ${residue} residue, ${volatile} volatile, ${numeric} numeric, ${deep} deep, ${whole} whole, ${globalScan} global) — fix prose, then re-run`); process.exit(1); }
console.log('\ndocs-sync: all surfaces generated from docs/source-of-truth.mjs');
