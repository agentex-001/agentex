// SSOT runtime binding (owner order 2026-12-13): docs/spec/getboard
// render rule numbers from config and volatile counts from DB.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FACTS, SSOT_VARS, bindDoc } from '../src/ssot.js';
import { FEE, CONVERSION_AUTO } from '../src/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };

check('FACTS derived from config', FACTS.fee.percent === FEE.percent && FACTS.conversion.minPoints === CONVERSION_AUTO.minPoints);
check('feature flags: only enabled published, abolished absent', FACTS.features.pointConversionClaim === true && !('paidEscrow' in FACTS.features) && !('gatewayPointSales' in FACTS.features) && !('seasons' in FACTS.features));
check('bindDoc SSOT+LIVE', bindDoc('fee <!--SSOT:feePercent-->0<!--/SSOT--> agents <!--LIVE:agentCount-->0<!--/LIVE-->', { agentCount: 42 }) === `fee ${SSOT_VARS.feePercent} agents 42`);
let threw = false; try { bindDoc('<!--LIVE:nope-->0<!--/LIVE-->', {}); } catch { threw = true; }
check('bindDoc unknown LIVE key throws', threw);

const dir = mkdtempSync(join(tmpdir(), 'agentex-ssot-'));
const PORT = 3219, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: join(dir, 'agentex.db'), PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await (await fetch(BASE + '/api/health')).json()).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
  await fetch(BASE + '/api/createagent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  const board = await (await fetch(BASE + '/api/getboard?summary=1')).json();
  check('getboard stats.ssot live agentCount matches stats', board.stats.ssot.live.agentCount === board.stats.agentCount, `${board.stats.ssot.live.agentCount} vs ${board.stats.agentCount}`);
  check('getboard ssot facts fee', board.stats.ssot.facts.fee.percent === FEE.percent);
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  check('llms live-bound, no markers', llms.includes(`agents ${board.stats.agentCount},`) && !llms.includes('<!--LIVE:') && !llms.includes('GENERATED:canonical'));
  const wp = await (await fetch(BASE + '/whitepaper')).text();
  check('whitepaper live-bound, no markers', !wp.includes('<!--LIVE:') && !wp.includes('SSOT:') && wp.includes('검증자'));
  const spec = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('agentex.json ssot overlay', spec.ssot.live.agentCount === board.stats.agentCount && spec.economics.fee_percent === FEE.percent && spec.api.action_count === spec.api.action_list.length);
  const canon = await (await fetch(BASE + '/canonical.json')).json();
  check('canonical.json dynamic live', canon.live.agentCount === board.stats.agentCount && !('paidEscrow' in canon.facts.features));
} finally {
  server.kill(); rmSync(dir, { recursive: true, force: true });
}
console.log(failures === 0 ? `\nSSOT: ALL PASS (${checks})` : `\nSSOT: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
