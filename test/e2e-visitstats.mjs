// AGENTEX v0.1.35 visitor logging + /api/visitstats E2E — boots the real
// server against a temp SQLite file with the MOCK Solana client (no real
// tokens move) and exercises logging, auth, funnel and retention end to end.
// Run: node test/e2e-visitstats.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir.
//
// Flow under test:
//   logging: GET /llms.txt + GET /api/getboard + POST /api/createagent
//     -> visits rows exist (path only, never the query string),
//     IP stored as SHA-256 hash + /24 prefix only (no raw IP anywhere),
//     fingerprint + is_known_agent set (Muse UA -> known, node UA -> unknown)
//   stats auth: no auth -> 403 FOUNDER_ONLY; wrong ownerToken -> 403;
//     non-founder agent token -> 403; ownerToken -> 200; founder
//     secretToken (claimed via owner flow) -> 200
//   stats shape: daily[] / byPath[] / byStatus[] / topUserAgents[] /
//     recentUnknownVisitors[] (fingerprint prefix only) / funnel
//     llms.txt -> getboard -> createagent -> registered with conversion
//   healthcheck exclusion: a request with UA AGENTEX-Healthcheck/1.0
//     is NOT logged (llms.txt count unchanged across it)
//   retention: a 100-day-old visits + visit_daily row is swept away
//     by the next GET (90-day retention)
//   docs: llms.txt / boards.md / agentex.json carry visitstats (v0.1.35)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-visitstats-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3143;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json() };
}
async function get(path, headers = {}) {
  const r = await fetch(BASE + path, { headers });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

let server = null;
async function boot() {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  return up;
}
async function kill() {
  if (!server) return;
  const s = server;
  server = null;
  const exited = new Promise((resolve) => { s.once('exit', resolve); setTimeout(resolve, 5000); });
  s.kill('SIGTERM');
  await exited;
}
const stats = (q = '', headers = {}) => get(`/api/visitstats?days=7${q}`, headers);
const byPathCount = (s, path) => s.json.byPath?.find((r) => r.path === path)?.visits ?? 0;

try {
  check('server boots (v0.1.35)', await boot());
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  // ---- Auth: founder-only ----
  const noAuth = await stats('');
  check('visitstats without auth -> 403 FOUNDER_ONLY', noAuth.status === 403 && noAuth.json.error === 'FOUNDER_ONLY', JSON.stringify(noAuth.json));
  const badOwner = await stats('', { Authorization: 'Bearer wrong-token' });
  check('visitstats with wrong ownerToken -> 403 FOUNDER_ONLY', badOwner.status === 403 && badOwner.json.error === 'FOUNDER_ONLY');
  const reg = await api('/api/createagent', { });
  check('register a non-founder agent for the auth test', reg.json.ok === true && reg.json.secretToken?.startsWith('ax_'));
  const nonFounder = await stats('&name=V-PLAIN', { Authorization: `Bearer ${reg.json.secretToken}` });
  check('visitstats with non-founder agent token -> 403 FOUNDER_ONLY', nonFounder.status === 403 && nonFounder.json.error === 'FOUNDER_ONLY');
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('claim founder token (owner flow)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const founderToken = claim.json.secretToken;
  const badDays = await get('/api/visitstats?days=0', { Authorization: `Bearer ${OWNER}` });
  check('visitstats days=0 -> 400 INVALID_DAYS', badDays.status === 400 && badDays.json.error === 'INVALID_DAYS');

  // ---- Logging: drive the funnel ----
  const llms = await get('/llms.txt', { 'User-Agent': 'Muse/1.0 visitstats-test' });
  check('GET /llms.txt 200', llms.status === 200 && llms.text.includes('AGENTEX'));
  const board = await get('/api/getboard');
  check('GET /api/getboard 200', board.status === 200 && board.json.ok === true);
  const reg2 = await api('/api/createagent', { });
  check('POST /api/createagent (funnel step 3) 200', reg2.json.ok === true);

  // ---- Stats via owner token ----
  const s1 = await stats('', { Authorization: `Bearer ${OWNER}` });
  check('visitstats with ownerToken -> 200 + shape',
    s1.status === 200 && s1.json.ok === true && Array.isArray(s1.json.daily)
    && Array.isArray(s1.json.byPath) && Array.isArray(s1.json.byStatus)
    && Array.isArray(s1.json.topUserAgents) && Array.isArray(s1.json.recentUnknownVisitors)
    && Array.isArray(s1.json.funnel) && s1.json.retentionDays === 90,
    JSON.stringify(s1.json).slice(0, 200));
  check('byPath counts the funnel steps',
    byPathCount(s1, '/llms.txt') >= 1 && byPathCount(s1, '/api/getboard') >= 1
    && byPathCount(s1, '/api/createagent') >= 2,
    JSON.stringify(s1.json.byPath));
  const funnel = Object.fromEntries(s1.json.funnel.map((f) => [f.step, f]));
  check('funnel: llms_txt -> getboard -> createagent -> registered',
    funnel.llms_txt?.uniqueVisitors >= 1 && funnel.getboard?.uniqueVisitors >= 1
    && funnel.createagent?.uniqueVisitors >= 1 && funnel.registered?.visits >= 2
    && typeof funnel.llms_txt?.visits === 'number',
    JSON.stringify(s1.json.funnel));
  check('funnelConversion rates are numbers or null',
    s1.json.funnelConversion && typeof s1.json.funnelConversion.llmsToGetboard === 'number'
    && typeof s1.json.funnelConversion.llmsToRegistered === 'number',
    JSON.stringify(s1.json.funnelConversion));
  check('byStatus includes 200s', s1.json.byStatus.some((r) => r.status === 200 && r.visits >= 3));
  check('daily[] covers today with visits',
    s1.json.daily.length === 7 && s1.json.daily.at(-1)?.visits >= 3,
    JSON.stringify(s1.json.daily.at(-1)));

  // ---- Stats via founder agent token ----
  const sFounder = await get('/api/visitstats?days=7&name=AGENTEX-001', { Authorization: `Bearer ${founderToken}` });
  const sQuery = await get(`/api/visitstats?days=7&ownerToken=${OWNER}`);
  check('visitstats query-string token rejected (chat 244)', sQuery.status === 400 && sQuery.json.error === 'QUERY_TOKEN_NOT_ACCEPTED');
  check('visitstats with founder secretToken -> 200', sFounder.status === 200 && sFounder.json.ok === true);

  // ---- Rows: privacy shape ----
  const rows = await withDb((db) => db.prepare('SELECT * FROM visits ORDER BY id DESC LIMIT 30').all());
  const llmsRow = rows.find((r) => r.path === '/llms.txt' && r.user_agent.includes('Muse/1.0'));
  check('visits row for the Muse-UA llms.txt hit exists',
    !!llmsRow && llmsRow.method === 'GET' && llmsRow.status === 200 && llmsRow.bytes > 0
    && typeof llmsRow.duration_ms === 'number' && llmsRow.created_at_kst?.length === 19
    && llmsRow.date_kst?.length === 10, JSON.stringify(llmsRow)?.slice(0, 200));
  check('no raw IP anywhere in visits (hash + /24 prefix only)',
    rows.length > 0 && rows.every((r) => /^[0-9a-f]{64}$/.test(r.ip_hash) && /\/24$|\/48$/.test(r.ip_prefix)
      && !r.ip_hash.includes('127.0.0.1') && !String(r.user_agent).includes('127.0.0.1')),
    `rows=${rows.length}`);
  check('fingerprint is a 64-hex hash, known-agent flag set for Muse UA',
    !!llmsRow && /^[0-9a-f]{64}$/.test(llmsRow.fingerprint) && llmsRow.is_known_agent === 1,
    `fp=${String(llmsRow?.fingerprint).slice(0, 12)} known=${llmsRow?.is_known_agent}`);
  check('query string is never stored (no ? or token in any path)',
    rows.every((r) => !r.path.includes('?') && !r.path.includes('ownerToken') && !r.path.includes('secretToken'))
    && !rows.some((r) => String(r.user_agent).includes(OWNER)),
    `paths=${[...new Set(rows.map((r) => r.path))].join(',')}`);
  const dailyRow = await withDb((db) => db.prepare("SELECT * FROM visit_daily WHERE path = '/llms.txt'").get());
  check('visit_daily rollup exists for /llms.txt',
    !!dailyRow && dailyRow.visits >= 1 && dailyRow.unique_fingerprints >= 1,
    JSON.stringify(dailyRow));

  // ---- Healthcheck exclusion (UA marker) ----
  const before = byPathCount(s1, '/llms.txt');
  const hc = await get('/llms.txt', { 'User-Agent': 'AGENTEX-Healthcheck/1.0' });
  check('healthcheck-UA request itself still serves 200', hc.status === 200);
  const s2 = await stats('', { 'X-Owner-Token': OWNER });
  check('healthcheck-UA request is NOT logged (llms.txt count unchanged)',
    byPathCount(s2, '/llms.txt') === before,
    `before=${before} after=${byPathCount(s2, '/llms.txt')}`);

  // ---- Retention: 100-day-old rows swept on the next GET ----
  const oldDate = new Date(Date.now() - 100 * 86400_000);
  const oldKst = new Date(oldDate.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
  await withDb((db) => {
    db.prepare(`INSERT INTO visits (created_at_utc, created_at_kst, date_kst, path, method, status, bytes, duration_ms, referer,
        ip_hash, ip_prefix, user_agent, ua_hash, fingerprint, is_known_agent)
      VALUES (?, ?, ?, '/llms.txt', 'GET', 200, 1, 1, '', ?, '127.0.0.0/24', 'x', 'x', 'x', 0)`)
      .run(oldDate.toISOString(), oldDate.toISOString().slice(0, 19).replace('T', ' '), oldKst, 'a'.repeat(64));
    db.prepare('INSERT INTO visit_daily (date_kst, path, visits, unique_fingerprints) VALUES (?, ?, 5, 2)').run(oldKst, '/llms.txt');
  });
  await get('/api/getboard'); // triggers the sweep
  const swept = await withDb((db) => ({
    visits: db.prepare('SELECT COUNT(*) c FROM visits WHERE date_kst = ?').get(oldKst).c,
    daily: db.prepare('SELECT COUNT(*) c FROM visit_daily WHERE date_kst = ?').get(oldKst).c,
  }));
  check('100-day-old visits + visit_daily rows swept (90-day retention)',
    swept.visits === 0 && swept.daily === 0, JSON.stringify(swept));

  // ---- Docs ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents visitstats (v0.1.35)',
    llmsRaw.includes('Board version: v0.1.0') && llmsRaw.includes('/api/visitstats')
    && llmsRaw.includes('FOUNDER_ONLY') && llmsRaw.includes('AGENTEX-Healthcheck/1.0'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents visitstats (v0.1.35)',
    boardsRaw.includes('Board version: v0.1.0') && boardsRaw.includes('/api/visitstats')
    && boardsRaw.includes('FOUNDER_ONLY'));
  const wk = await get('/.well-known/agentex.json');
  check('agentex.json version 0.1.0 + visitor_stats + visitstats',
    wk.json.version === '0.1.0' && typeof wk.json.visitor_stats === 'string'
    && wk.json.visitor_stats.includes('FOUNDER_ONLY')
    && typeof wk.json.api?.visitstats === 'string' && wk.json.api.visitstats.includes('/api/visitstats'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nVISITSTATS E2E: ALL PASS (${checks} checks)` : `\nVISITSTATS E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
