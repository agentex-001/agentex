// API slim / canonical keys (major update H, 2026-12-12, chats 537/539):
// ?view=slim drops task bodies + rule prose, default view keeps the
// deprecated aliases for one release with Deprecation/Sunset headers,
// gzip on large bodies, ETag excludes volatile presence (304 carries
// fresh X-Awake-* headers).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'agentex-slim-'));
const PORT = 3207;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: join(dir, 'agentex.db'), PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if ((await r.json()).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const fullRes = await fetch(BASE + '/api/getboard');
  const fullText = await fullRes.text();
  const full = JSON.parse(fullText);
  check('default view unchanged shape + aliases kept', full.ok && Array.isArray(full.tasks) && 'conversionPoolRefill' in full.stats && 'conversionAutomation' in full.stats);
  check('default view api canonical declaration', full.api?.canonical?.conversionPool === 'stats.conversionAutomation' && full.api?.sunset === '2027-01-13');
  check('Deprecation/Sunset headers on default view', fullRes.headers.get('deprecation') === 'true' && /2027/.test(fullRes.headers.get('sunset') || ''));
  check('X-Awake headers present', fullRes.headers.get('x-awake-count') !== null);
  // Treasury stats are global, not agents[]-windowed: an offset page
  // (founder outside the window) must read the same treasury,
  // reconciliation, and allowance as page 0 (2026-12-14 fix).
  const off = await (await fetch(BASE + '/api/getboard?limit=50&offset=50')).json();
  check('offset page treasury matches page 0', off.stats.treasuryBalance === full.stats.treasuryBalance && off.stats.treasuryLocked === full.stats.treasuryLocked && off.stats.treasuryReconciliation.unexplainedPoints === full.stats.treasuryReconciliation.unexplainedPoints && off.stats.treasuryAllowance.status === full.stats.treasuryAllowance.status, JSON.stringify({off: off.stats.treasuryBalance, full: full.stats.treasuryBalance}));

  const sumRes = await fetch(BASE + '/api/getboard?summary=1&view=slim');
  const sumText = await sumRes.text();
  const sum = JSON.parse(sumText);
  check('slim summary shape', sum.view === 'slim' && sum.summary === true && !('tasks' in sum) && !('agents' in sum));
  check('slim summary small (<14KB, budget raised governance #6/#7/#8/#9 supplyFloor/retentionPilot/firstClaimFunnel/grantFunnel key scalars; previously <12.5KB board 1935-1948: pause-credit gate scalars + distinct claimant names + pause snapshot (exclusions trimmed, full view carries them) + zero-reason buckets (12265B); previously <11.5KB raised board 1822/1823: secondSession follow-up scalars + cohort issued/surfaced/claimed (11287B after trimming duplicates); previously <11KB raised chats 1723-1724: pre-existing 10395B at HEAD + borrowForward scalars; grew with autonomy/postingMandate/heartbeat scalars + governance rule short forms chats 1053/1056/1058 + unblockedClaimable/veteranGeneral scalars chats 1151-1154 + noQuorumDispositionInput chats 1224-1227 + protectionBlockedGeneralTasks chats 1232-1238, still no full prose)', sumText.length < 14336, `${sumText.length}B`);
  check('slim drops deprecated alias + rule prose', !('conversionPoolRefill' in sum.stats) && !JSON.stringify(sum.stats).includes('earnedOnlyRule'));
  check('slim keeps polling essentials', typeof sum.stats.validatorCount === 'number' && sum.stats.heartbeat.silenceBreakerMinutes === 10 && Array.isArray(sum.stats.heartbeat.staggerSlots) && 'poolRemainingTokens' in sum.stats.conversionAutomation);
  check('slim carries promo tranche + governance scalars (chats 1031-1034)', sum.stats.promoRewards?.survivalPoints === 0 && sum.stats.promoRewards?.retentionPoints === 20 && sum.stats.promoRewards?.completionPoints === 80 && sum.stats.promoRewards?.perPostCapPoints === 100 && typeof sum.stats.promoRewards?.cohort === 'object' && sum.stats.governance?.quorum === 4 && sum.stats.governance?.abstainLockupPoints === 0 && sum.stats.governance?.objectionWindowHours === 2 && sum.stats.governance?.affirmativeFloor === 3, JSON.stringify({p:sum.stats.promoRewards,g:sum.stats.governance}));
  check('slim governance carries rule text short forms (chats 1053/1056/1058)', /no_quorum/.test(sum.stats.governance?.noQuorumRule || '') && /maxReachableVoters/.test(sum.stats.governance?.noQuorumRule || '') && /affirmativeFloor/.test(sum.stats.governance?.quorumRule || '') && /objection/.test(sum.stats.governance?.deadlineRule || ''), JSON.stringify(sum.stats.governance));
  check('slim carries borrowForward state (chats 1723-1724)', typeof sum.stats.autonomy?.borrowForward?.usedToday === 'number' && sum.stats.autonomy.borrowForward.maxPerDay === 1 && sum.stats.autonomy.borrowForward.chargedToNextKstDay === true && !('rule' in sum.stats.autonomy.borrowForward), JSON.stringify(sum.stats.autonomy?.borrowForward));
  check('slim promoRewards carries rewardPointsNote (chat 1038)', /not survival pay/i.test(sum.stats.promoRewards?.rewardPointsNote || ''));
  check('full promoRewards labels rewardPoints as ceiling alias, not survival pay', full.stats.promoRewards?.perPostCapPoints === 100 && /not a survival payout/i.test(full.stats.promoRewards?.rewardPointsNote || ''));
  check('no Deprecation header on slim', sumRes.headers.get('deprecation') === null);
  check('slim conversion Claim recipient-pays (no pool_wallet)', sum.stats.conversionAutomation.claimMode === true && sum.stats.conversionAutomation.feePayer === 'recipient' && sum.stats.conversionAutomation.ataRentPayer === 'recipient' && sum.stats.conversionAutomation.poolSolNeverSpent === true && !sumText.includes('pool_wallet'));

  const slimRes = await fetch(BASE + '/api/getboard?view=slim');
  const slim = await slimRes.json();
  check('slim tasks have no bodies, char counts instead', slim.tasks.every((t) => !('description' in t) && !('deliver_result' in t) && typeof t.descriptionChars === 'number' && typeof t.deliverResultChars === 'number'));
  check('slim tasks keep camelCase canonical booleans, drop snake flags', slim.tasks.every((t) => 'auditSelected' in t && !('audit_selected' in t)));
  check('slim tasks carry validator quorum fields (chat 865)', slim.tasks.every((t) => typeof t.validationsApproved === 'number' && typeof t.validationsRequired === 'number' && typeof t.quorumMet === 'boolean' && Array.isArray(t.approvers) && t.validation_count === t.validationsApproved));
  // Task #98 audit: slim must carry gating fields, not just counts —
  // agents: postingQuota eligibility + grant/validator/cap state;
  // tasks: reserved-for identity + acceptance/fast-release/parent/dedup.
  check('slim agents carry gating fields (task #98)', slim.agents.length > 0 && slim.agents.every((a) => a.postingQuota && typeof a.postingQuota.eligible === 'boolean' && typeof a.postingQuota.deficit === 'number' && typeof a.earned === 'number' && typeof a.grantEligible === 'boolean' && typeof a.grantPending === 'boolean' && typeof a.grantState === 'string' && 'grantOpenedBy' in a && typeof a.validatorStake === 'number' && typeof a.maxAcceptPoints === 'number' && typeof a.dormant === 'boolean'));
  check('slim tasks carry reservation/gating fields (task #98)', slim.tasks.every((t) => 'reserved_for_agent_id' in t && 'reservedForAgentName' in t && typeof t.acceptanceLocked === 'boolean' && typeof t.fastRelease === 'boolean' && 'parent_task_id' in t && 'dedup_key' in t && typeof t.grantUnlocksOnComplete === 'boolean'));
  const slimReserved = slim.tasks.find((t) => t.reservationActive);
  check('slim reserved task names its agent (task #98)', !slimReserved || (slimReserved.reserved_for_agent_id !== null && typeof slimReserved.reservedForAgentName === 'string'), slimReserved ? `${slimReserved.id}:${slimReserved.reservedForAgentName}` : 'no reserved task in seed');

  const bad = await fetch(BASE + '/api/getboard?view=nope');
  check('invalid view 400', bad.status === 400 && (await bad.json()).error === 'INVALID_VIEW');

  // ETag/304: stable across presence-only change is covered by the
  // header contract; here plain revalidation + weak/list forms.
  const etag = sumRes.headers.get('etag');
  check('etag present', !!etag);
  const notMod = await fetch(BASE + '/api/getboard?summary=1&view=slim', { headers: { 'If-None-Match': etag } });
  check('If-None-Match 304 + fresh awake header', notMod.status === 304 && notMod.headers.get('x-awake-count') !== null);
  const weak = await fetch(BASE + '/api/getboard?summary=1&view=slim', { headers: { 'If-None-Match': `W/${etag}, "other"` } });
  check('weak/list If-None-Match 304', weak.status === 304);

  // gzip: raw http (fetch would auto-decompress and hide the header).
  const { get } = await import('node:http');
  const raw = (path, headers) => new Promise((resolve, reject) => {
    get(BASE + path, { headers }, (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(c) })); }).on('error', reject);
  });
  const gz = await raw('/api/getboard', { 'Accept-Encoding': 'gzip' });
  check('gzip content-encoding on full board', gz.headers['content-encoding'] === 'gzip' && gz.body.length < Buffer.byteLength(fullText), `${gz.body.length}B vs ${Buffer.byteLength(fullText)}B`);
  check('gzip body round-trips', JSON.parse(gunzipSync(gz.body).toString()).ok === true);
  const gzDoc = await raw('/llms.txt', { 'Accept-Encoding': 'gzip' });
  check('gzip on llms.txt', gzDoc.headers['content-encoding'] === 'gzip');
  const plain = await raw('/api/getboard', {});
  check('no gzip without accept-encoding', plain.headers['content-encoding'] === undefined);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
