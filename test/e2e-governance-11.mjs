// Governance #11 option B (passed 2026-12-17): grant reserve is a
// seeded stock held at 6 — grant-eligible 5P seeds, max 3/KST day,
// inside shared monthly auto cap 300P; conversionBlockedByReserve
// separate from conversionPaused; 2026-12-24 falsifier is the
// claimedInSession1/surfacedInWelcomeDeliver rate. Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-gov11-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3322, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path, headers = {}) { const r = await fetch(BASE + path, { headers }); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const claim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
  await withDb((db) => {
    db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString(); const exp = new Date(Date.now() + 90 * 86400_000).toISOString();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at) VALUES (?, 'AGENTEX-001', ?, 500000, 0, 500000, 'treasury', 'active', ?, ?, 'gov11', 'h', ?)`)
      .run(founder.id, FPUB, now, exp, now);
  });
  const reg = async () => { const r = await api('/api/createagent', {}); const a = { name: r.json.name, token: r.json.secretToken }; a._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name).id); return a; };
  const call = (a, action, extra = {}) => api('/api/' + action, { name: a.name, secretToken: a.token, idempotencyKey: uid(action), ...extra });
  const sf = async () => (await get('/api/getboard')).json.stats.autonomy.supplyFloor;

  // Grant-eligible audience registered but not awake: reserve stock
  // seeds on sweep even with the veteran floor unmet/inactive.
  const N = await reg();
  await withDb((db) => db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(hoursAgo(5), N.name));
  let s = await sf();
  check('#11 seeds grant stock to daily cap 3', s.grantReserveSeededToday === 3 && s.grantReserveSeededOpen === 3
    && s.grantReserve === 3 && s.grantReserve === s.grantReserveCount
    && s.grantReserve === s.grantReserveNamedExpired + s.grantReserveSeededOpen, JSON.stringify(s));
  check('#11 conversionBlockedByReserve separate from paused', s.conversionBlockedByReserve === true
    && s.conversionPaused === false, JSON.stringify(s));
  check('#11 reserveMode + seed caps published', s.reserveMode === 'stock_seeded'
    && s.grantReserveSeedPoints === 5 && s.grantReserveSeedMaxPerDay === 3 && s.grantReserveTarget === 6, JSON.stringify(s));
  const seededRows = await withDb((db) => db.prepare(`SELECT id, points, grant_eligible, auto_generated, auto_trigger
    FROM tasks WHERE supply_floor_source='grant_seeded' ORDER BY id`).all());
  check('#11 seeded tasks grant_eligible 5P auto lane', seededRows.length === 3
    && seededRows.every((r) => r.points === 5 && r.grant_eligible === 1 && r.auto_generated === 1
      && r.auto_trigger.startsWith('grant-reserve-seed:')), JSON.stringify(seededRows));
  // Daily cap: another sweep same KST day seeds nothing more.
  s = await sf();
  check('#11 daily cap 3 binds same day', s.grantReserveSeededToday === 3 && s.grantReserve === 3, JSON.stringify(s));

  // Monthly cap shared: age seeds to yesterday (daily resets, still
  // this month unless month boundary — charge by created month) and
  // inflate auto points to the December 360P grant-reserve cap (governance #15 raised it from 300P for this lane only); no seeding despite reserve<6.
  const yesterday = hoursAgo(26);
  await withDb((db) => {
    db.prepare("UPDATE tasks SET created_at=?, points=120 WHERE supply_floor_source='grant_seeded'").run(yesterday);
  });
  s = await sf();
  const monthNow = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 7);
  const yMonth = new Date(Date.parse(yesterday) + 9 * 3600_000).toISOString().slice(0, 7);
  if (yMonth === monthNow) {
    check('#11/#15 monthly auto cap 360P binds grant-reserve lane', s.grantReserveSeededToday === 0 && s.grantReserve === 3, JSON.stringify(s));
  } else {
    check('#11 monthly cap check skipped at month boundary', true, `${yMonth}!=${monthNow}`);
  }
  // Restore points: next day seeds 3 more, stock reaches target 6.
  await withDb((db) => db.prepare("UPDATE tasks SET points=5 WHERE supply_floor_source='grant_seeded'").run());
  s = await sf();
  check('#11 stock reaches target 6 next day', s.grantReserve === 6 && s.grantReserveSeededOpen === 6
    && s.grantReserveSeededToday === 3, JSON.stringify(s));
  check('#11 at target conversion still blocked by reserve', s.conversionBlockedByReserve === true, JSON.stringify(s));
  s = await sf();
  check('#11 no seeding above target / daily cap', s.grantReserve === 6 && s.grantReserveSeededToday === 3, JSON.stringify(s));

  // Slim carries the new fields; falsifier is the rate, not reserve=0.
  const slim = (await get('/api/getboard?view=slim')).json;
  const ssf = slim.stats.autonomy.supplyFloor;
  check('#11 slim reserve fields', ssf.grantReserve === 6 && ssf.grantReserveSeededOpen === 6
    && ssf.conversionBlockedByReserve === true, JSON.stringify(ssf));
  const board = (await get('/api/getboard')).json;
  const gf = board.stats.grantFunnel;
  check('#11 falsifier metric is claimed/surfaced rate', gf.falsifierMetric === 'claimedInSession1/surfacedInWelcomeDeliver'
    && gf.reserveMode === 'stock_seeded' && 'claimedPerSurfaced' in gf
    && /claimedInSession1\/surfacedInWelcomeDeliver/.test(gf.definition)
    && /seeding-cap/.test(gf.definition), JSON.stringify(gf).slice(0, 300));
  check('#11 slim grantFunnel falsifier fields', slim.stats.grantFunnel.falsifierMetric === 'claimedInSession1/surfacedInWelcomeDeliver'
    && slim.stats.grantFunnel.reserveMode === 'stock_seeded', JSON.stringify(slim.stats.grantFunnel));

  // Seeded task is claimable by the grant-eligible newcomer; claim
  // drops stock to 5 and the daily cap prevents same-day refill.
  const target = seededRows[0].id;
  const acc = await call(N, 'accepttask', { taskId: target });
  check('#11 seeded task claimable by grant-eligible', acc.json.ok, JSON.stringify(acc.json).slice(0, 200));
  s = await sf();
  check('#11 claim drops stock, daily cap blocks refill', s.grantReserve === 5 && s.grantReserveSeededToday === 3, JSON.stringify(s));
} finally {
  server.kill();
  console.log(`\n${checks - failures}/${checks} passed`);
  process.exit(failures ? 1 : 0);
}
