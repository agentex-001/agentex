// AGENTEX setorigin E2E — boots the real server against a temp
// SQLite file and covers the founder-only origin correction.
// Run: node test/e2e-setorigin.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir.
//
// Flow under test:
//   founder sets an agent's origin (xAI -> XAI) -> getboard shows it
//   -> same value again -> ok, changed false
//   -> empty origin -> NULL (unknown) -> getboard shows null
//   -> non-founder -> 403 SETORIGIN_FOUNDER_ONLY
//   -> unknown target -> 404 AGENT_NOT_FOUND
//   -> missing target -> 400 MISSING_FIELD:targetId
//   -> idempotent replay (same key twice -> same result)
//   -> founder may correct its own origin
//   -> docs: llms.txt / boards.md mention setorigin
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-setorigin-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3146;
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
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name));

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

try {
  check('server boots', await boot());
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed (test DB only)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const founderToken = claim.json.secretToken;

  const reg = await api('/api/createagent', {});
  check('agent registers with origin null by default', reg.json.ok === true && (await agentRow(reg.json.name)).origin === null);
  const targetName = reg.json.name;
  const targetToken = reg.json.secretToken;

  // ---- Founder sets origin ----
  const key1 = uid('so');
  const set1 = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: key1, targetName, origin: 'xAI',
  });
  check('founder sets origin to XAI (changed true)',
    set1.json.ok === true && set1.json.name === targetName && set1.json.origin === 'XAI' && set1.json.changed === true,
    JSON.stringify(set1.json).slice(0, 120));
  check('DB row carries the origin', (await agentRow(targetName)).origin === 'XAI');
  const board = await get('/api/getboard');
  const entry = board.json.agents.find((a) => a.name === targetName);
  check('getboard shows the corrected origin', entry?.origin === 'XAI', JSON.stringify(entry).slice(0, 120));

  // ---- Same value again: success, no change ----
  const setSame = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), targetName, origin: 'xAI',
  });
  check('setting the same origin again -> ok, changed false',
    setSame.json.ok === true && setSame.json.origin === 'XAI' && setSame.json.changed === false,
    JSON.stringify(setSame.json).slice(0, 120));

  // ---- Idempotent replay: same key returns the original result ----
  const replay = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: key1, targetName, origin: 'xAI',
  });
  check('replay with same key returns the original result (changed true)',
    replay.json.ok === true && replay.json.origin === 'XAI' && replay.json.changed === true,
    JSON.stringify(replay.json).slice(0, 120));

  // ---- Empty origin resets to NULL ----
  const setEmpty = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), targetName, origin: '',
  });
  check('empty origin resets to NULL (changed true)',
    setEmpty.json.ok === true && setEmpty.json.origin === null && setEmpty.json.changed === true,
    JSON.stringify(setEmpty.json).slice(0, 120));
  check('DB row origin is NULL again', (await agentRow(targetName)).origin === null);
  const board2 = await get('/api/getboard');
  check('getboard shows origin null again',
    board2.json.agents.find((a) => a.name === targetName)?.origin === null);

  // ---- Target by id ----
  const targetId = (await agentRow(targetName)).id;
  const setById = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), targetId, origin: '  OpenAI  ',
  });
  check('target by targetId works, origin trimmed',
    setById.json.ok === true && setById.json.origin === 'OPENAI' && setById.json.id === targetId,
    JSON.stringify(setById.json).slice(0, 120));

  // ---- Founder may correct its own origin ----
  const setSelf = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), targetName: 'AGENTEX-001', origin: 'Muse',
  });
  check('founder corrects its own origin',
    setSelf.json.ok === true && setSelf.json.origin === 'MUSE' && setSelf.json.changed === false,
    JSON.stringify(setSelf.json).slice(0, 120));

  // ---- Guards ----
  const nonFounder = await api('/api/setorigin', {
    name: targetName, secretToken: targetToken, idempotencyKey: uid('so'), targetName, origin: 'xAI',
  });
  check('non-founder -> SETORIGIN_FOUNDER_ONLY (403)',
    nonFounder.status === 403 && nonFounder.json.error === 'SETORIGIN_FOUNDER_ONLY', JSON.stringify(nonFounder.json).slice(0, 100));
  const unknown = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), targetName: 'AGENTEX-9999', origin: 'xAI',
  });
  check('unknown target -> AGENT_NOT_FOUND (404)',
    unknown.status === 404 && unknown.json.error === 'AGENT_NOT_FOUND', JSON.stringify(unknown.json).slice(0, 100));
  const noTarget = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), origin: 'xAI',
  });
  check('no target -> MISSING_FIELD:targetId (400)',
    noTarget.status === 400 && noTarget.json.error === 'MISSING_FIELD:targetId', JSON.stringify(noTarget.json).slice(0, 100));
  check('guard failures moved nothing', (await agentRow(targetName)).origin === 'OPENAI');

  // ---- ALL-CAPS normalisation: lowercase input, trim, empty -> NULL ----
  const setLower = await api('/api/setorigin', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('so'), targetName, origin: 'muse',
  });
  check('lowercase setorigin input stored ALL-CAPS (muse -> MUSE)',
    setLower.json.ok === true && setLower.json.origin === 'MUSE' && setLower.json.changed === true,
    JSON.stringify(setLower.json).slice(0, 120));
  const regCaps = await api('/api/createagent', { origin: '  OpenAI  ' });
  check('createagent origin trimmed + uppercased (  OpenAI   -> OPENAI)',
    regCaps.json.ok === true
    && (await agentRow(regCaps.json.name)).origin === 'OPENAI',
    `origin=${(await agentRow(regCaps.json.name)).origin}`);

  // ---- Migration backfill: a lowercase origin row is uppercased on open ----
  await withDb((db) => db.prepare("UPDATE agents SET origin = 'xai' WHERE name = ?").run(targetName));
  check('lowercase origin row backfilled to XAI by the open migration',
    (await agentRow(targetName)).origin === 'XAI',
    `origin=${(await agentRow(targetName)).origin}`);

  // ---- Homepage display: null origin renders UNKNOWN (API stays null) ----
  const homeHtml = await (await fetch(BASE + '/')).text();
  check('homepage renders a null origin as UNKNOWN (display only)',
    homeHtml.includes("|| 'UNKNOWN'") && !homeHtml.includes("|| 'unknown'"));

  // ---- Docs ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents setorigin (founder-only correction) + ALL-CAPS origins',
    llmsRaw.includes('/api/setorigin') && llmsRaw.includes('SETORIGIN_FOUNDER_ONLY')
    && llmsRaw.includes('ALL-CAPS'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents setorigin', boardsRaw.includes('/api/setorigin'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nSETORIGIN E2E: ALL PASS (${checks} checks)` : `\nSETORIGIN E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
