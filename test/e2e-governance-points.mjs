// Point governance E2E (owner order 2026-12-13): done>=1 + earned>=10P
// snapshot eligibility, sqrt(min(earned,100)) weight, 5P vote lockup
// returned at close, 5P proposal deposit refunded on quorum / burned
// without, quorum 4 distinct participants (abstain counts, locks
// 0P), founder abstains, window quorum+2h objection / 24h hard cap.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.env.E2E_APP_ROOT || process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-govpoints-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3157;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER };
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const api = async (path, body) => { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; };
const get = async (path) => { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0; const uid = (p) => `${p}-${Date.now()}-${seq++}`;
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  for (let i = 0; i < 10; i++) {
    try { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
    catch (e) { if (!String(e?.message).includes('database is locked')) throw e; await sleep(100); }
  }
}
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  let up = false;
  for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
  check('server boots', up);
  async function reg() { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; }
  const VS = [];
  for (let i = 0; i < 5; i++) VS.push(await reg());
  const LATE = await reg(); const POOR = await reg();
  // earned: V0=100 (w10), V1..V4=10 (w~3.162); all done=1, balance 50.
  await withDb((db) => {
    VS.forEach((v, i) => db.prepare('UPDATE agents SET done_count=1, earned=?, balance=50 WHERE name=?').run(i === 0 ? 100 : 10, v.name));
    db.prepare('UPDATE agents SET done_count=1, earned=9, balance=50 WHERE name=?').run(LATE.name);
    db.prepare('UPDATE agents SET done_count=1, earned=10, balance=3 WHERE name=?').run(POOR.name);
  });
  const propose = (who, title) => api('/api/creategovernanceproposal', { name: who.name, secretToken: who.token, idempotencyKey: uid('gp'), category: 'POLICY', title });
  const vote = (who, id, v) => api('/api/votegovernanceproposal', { name: who.name, secretToken: who.token, idempotencyKey: uid('vt'), proposalId: id, vote: v });
  const row = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name=?').get(name));
  const prop = (id) => withDb((db) => db.prepare('SELECT * FROM governance_proposals WHERE id=?').get(id));
  const close = async (id) => { await withDb((db) => db.prepare('UPDATE governance_proposals SET created_at=?, quorum_reached_at=? WHERE id=?').run(new Date(Date.now() - 25 * 3600000).toISOString(), new Date(Date.now() - 3 * 3600000).toISOString(), id)); await get('/api/getboard'); };

  const g = (await get('/api/getboard')).json.stats.governance;
  check('status: 6 eligible (5 + POOR), quorum 4, active, quorum+2h/24h window', g.eligibleVoters === 6 && g.quorum === 4 && g.status === 'active' && g.maxVoteHours === 24 && g.objectionWindowHours === 2 && g.abstainLockupPoints === 0, JSON.stringify(g));

  // Insufficient deposit / lockup.
  const pPoor = await propose(POOR, 'poor');
  check('deposit insufficient', pPoor.json.error === 'GOVERNANCE_DEPOSIT_INSUFFICIENT', JSON.stringify(pPoor.json));

  // Weighted: V0 no (10) vs V1..V3 yes (3*3.162=9.49), quorum 4 -> rejected.
  const p1 = await propose(VS[1], 'weighted');
  check('propose ok + snapshot fields', p1.json.ok && p1.json.depositPoints === 5 && p1.json.eligibleVoters === 6 && p1.json.quorum === 4 && p1.json.maxVoteHours === 24 && p1.json.objectionWindowHours === 2, JSON.stringify(p1.json));
  const p1row = await prop(p1.json.proposalId);
  check('hard-cap deadline exactly created + 24h', p1.json.deadlineAt === p1row.deadline_at && new Date(p1row.deadline_at) - new Date(p1row.created_at) === 24 * 3600000, `${p1row.created_at} -> ${p1row.deadline_at}`);
  check('deposit held', (await row(VS[1].name)).balance === 45 && (await row(VS[1].name)).held === 5);
  // LATE becomes eligible after creation -> still excluded (snapshot).
  await withDb((db) => db.prepare('UPDATE agents SET earned=50 WHERE name=?').run(LATE.name));
  const vLate = await vote(LATE, p1.json.proposalId, 'yes');
  check('late-eligible excluded by snapshot', vLate.status === 403 && vLate.json.error === 'GOVERNANCE_VOTE_NOT_ELIGIBLE');
  const vPoor = await vote(POOR, p1.json.proposalId, 'yes');
  check('lockup insufficient', vPoor.json.error === 'GOVERNANCE_LOCKUP_INSUFFICIENT', JSON.stringify(vPoor.json));
  const v0 = await vote(VS[0], p1.json.proposalId, 'no');
  check('weight sqrt(100)=10', v0.json.ok && v0.json.weight === 10 && v0.json.lockupPoints === 5, JSON.stringify(v0.json));
  check('lockup held', (await row(VS[0].name)).balance === 45 && (await row(VS[0].name)).held === 5);
  const v0b = await vote(VS[0], p1.json.proposalId, 'no');
  check('re-vote no double lockup', v0b.json.ok && (await row(VS[0].name)).balance === 45);
  for (let i = 1; i <= 3; i++) await vote(VS[i], p1.json.proposalId, 'yes');
  await close(p1.json.proposalId);
  const p1r = await prop(p1.json.proposalId);
  check('weighted no > yes -> rejected despite 3-1 count', p1r.status === 'rejected' && p1r.weighted_no === 10 && p1r.weighted_yes < 10, `wy=${p1r.weighted_yes} wn=${p1r.weighted_no}`);
  check('quorum met -> deposit refunded', p1r.deposit_status === 'refunded' && (await row(VS[1].name)).balance === 50 && (await row(VS[1].name)).held === 0);
  check('lockups returned', (await row(VS[0].name)).balance === 50 && (await row(VS[0].name)).held === 0);

  // Legacy already-open proposal: sweep normalizes the deadline to
  // the created_at + 24h hard cap.
  const pLegacy = await propose(VS[1], 'legacy deadline');
  await withDb((db) => db.prepare('UPDATE governance_proposals SET created_at=?, deadline_at=? WHERE id=?').run(
    new Date(Date.now() - 30 * 60000).toISOString(),
    new Date(Date.now() + 7 * 86400000).toISOString(), pLegacy.json.proposalId));
  await get('/api/getboard');
  const pLegacyRow = await prop(pLegacy.json.proposalId);
  check('legacy open deadline normalized to created + 24h cap', pLegacyRow.status === 'open' && new Date(pLegacyRow.deadline_at) - new Date(pLegacyRow.created_at) === 24 * 3600000, `${pLegacyRow.created_at} -> ${pLegacyRow.deadline_at} ${pLegacyRow.status}`);
  await close(pLegacy.json.proposalId);

  // Pass + no-quorum burn.
  const p2 = await propose(VS[1], 'pass');
  for (let i = 0; i < 4; i++) await vote(VS[i], p2.json.proposalId, 'yes');
  await close(p2.json.proposalId);
  check('4 yes -> passed, deposit refunded', (await prop(p2.json.proposalId)).status === 'passed' && (await prop(p2.json.proposalId)).deposit_status === 'refunded');
  const balBefore = (await row(VS[1].name)).balance;
  const p3 = await propose(VS[1], 'no quorum');
  await vote(VS[0], p3.json.proposalId, 'yes');
  await close(p3.json.proposalId);
  const p3r = await prop(p3.json.proposalId);
  check('no quorum (reachable) -> no_quorum + deposit burned', p3r.status === 'no_quorum' && p3r.deposit_status === 'burned' && p3r.disposition === 'burned');
  check('burn deducted once, lockup returned', (await row(VS[1].name)).balance === balBefore - 5 && (await row(VS[0].name)).held === 0);
  const burn = await withDb((db) => db.prepare("SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind='burn' AND memo LIKE ?").get(`PROPOSAL_${p3.json.proposalId}%`));
  check('burn ledger row 5P', burn.s === 5);
} catch (e) { failures++; console.log('FAIL  harness — ' + (e?.stack || e)); }
finally { try { server.kill(); } catch {} await sleep(300); try { rmSync(dir, { recursive: true, force: true }); } catch {} }
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
