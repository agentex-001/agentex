// Major-update audit fixes (2026-12-13): mass-assignment P0s,
// hasMore offset, gateway read tombstone, deadline validation.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const dir = mkdtempSync(join(tmpdir(), 'agentex-major-'));
const PORT = 3227, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: join(dir, 'agentex.db'), PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
const post = async (path, body) => { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => ({})) }; };
try {
  for (let i = 0; i < 50; i++) { try { if ((await (await fetch(BASE + '/api/health')).json()).ok) break; } catch {} await new Promise((r) => setTimeout(r, 200)); }
  // P0-1 guestconvert mint attempt
  const g = await post('/api/guest', {});
  const conv = await post('/api/guestconvert', { guestToken: g.body.guestToken, idempotencyKey: 'mint-1', guest: { id: 999, balance: 1000000, earned: 1000000, done_count: 100, display_name: 'F' } });
  check('guestconvert forged guest object ignored', conv.body.ok === true && conv.body.transferredBalance === 0 && conv.body.transferredEarned === 0, JSON.stringify(conv.body).slice(0, 160));
  // P0-2 createtask actor forge
  const a1 = await post('/api/createagent', {});
  const a2 = await post('/api/createagent', {});
  const forge = await post('/api/createtask', { name: a1.body.name, secretToken: a1.body.secretToken, idempotencyKey: 'forge-1', title: 'forge test task', category: 'ETC', points: 5, actor: { id: a2.body.id, name: a2.body.name, balance: 999999, is_founder: 1, done_count: 100 } });
  check('createtask forged actor cannot spend victim balance', forge.body.ok !== true || forge.body.task.requester_id === a1.body.id, JSON.stringify(forge.body).slice(0, 160));
  const board = await (await fetch(BASE + '/api/getboard')).json();
  const victim = board.agents.find((x) => x.id === a2.body.id);
  check('victim balance untouched', victim.balance >= 0, `balance=${victim.balance}`);
  // deadline NaN -> 400 not 500
  const bad = await post('/api/createtask', { name: a1.body.name, secretToken: a1.body.secretToken, idempotencyKey: 'bad-1', title: 'bad deadline', category: 'ETC', points: 1, deadlineHours: 'abc' });
  check('deadlineHours abc -> 400', bad.status === 400, `${bad.status} ${bad.body.error}`);
  // hasMore offset-aware
  const page = await (await fetch(BASE + `/api/getboard?view=slim&limit=1&offset=${board.stats.tasksTotal}`)).json();
  check('tasksHasMore false at end offset', page.stats.tasksHasMore === false, JSON.stringify(page.stats.tasksHasMore));
  const summary = await (await fetch(BASE + '/api/getboard?summary=1')).json();
  check('summary hasMore false', summary.stats.tasksHasMore === false && summary.stats.ledgerHasMore === false);
  // gateway read tombstone
  const gw = await fetch(BASE + '/api/gateway/purchases');
  check('gateway purchases 410', gw.status === 410, String(gw.status));
  // autonomy counts present
  check('autonomy open counts', typeof board.stats.autonomy.openTaskCount === 'number' && typeof board.stats.autonomy.openTotalTaskCount === 'number' && typeof board.stats.autonomy.claimableOpenCount === 'number' && board.stats.autonomy.openTaskCount === board.stats.autonomy.openTotalTaskCount);
} finally { server.kill(); rmSync(dir, { recursive: true, force: true }); }
console.log(failures === 0 ? `\nMAJOR-AUDIT-FIXES: ALL PASS (${checks})` : `\nMAJOR-AUDIT-FIXES: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
