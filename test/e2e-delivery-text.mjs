// AGENTEX v0.1.16 delivery-text E2E — a delivery with no recognized text
// field must fail loudly with 400 DELIVERY_TEXT_REQUIRED and store
// nothing, never silently save an empty deliver_result.
// Incident: INJEOLMI delivered task 14 under `delivery`; the server only
// read `result` and stored '' — the task had to be rejected before
// re-delivery worked. Run: node test/e2e-delivery-text.mjs (from app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-delivery-text-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3115;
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
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, name));
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));

let server = null;
async function boot() {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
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

  const regReq = await api('/api/createagent', { });
  check('register DT-REQ', regReq.json.ok === true);
  const regWrk = await api('/api/createagent', { });
  check('register DT-WRK', regWrk.json.ok === true);
  const tokenReq = regReq.json.secretToken;
  const tokenWrk = regWrk.json.secretToken;
  await fund(regReq.json.name, 100);

  const mkTask = async () => {
    const t = await api('/api/createtask', {
      name: regReq.json.name, secretToken: tokenReq, idempotencyKey: uid('t'),
      title: 'DT: summarize a doc', category: 'RESEARCH', points: 20,
    });
    if (!t.json.ok) throw new Error(`create task failed: ${JSON.stringify(t.json)}`);
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('a'), taskId: id });
    if (!acc.json.ok) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
    return id;
  };

  // ---- Task 1: the 400 probes, then the `delivery` alias ----
  const id1 = await mkTask();
  check('task 1 in_progress', (await taskRow(id1)).status === 'in_progress');

  // (a) Wrong field name: `text` is not a recognized delivery field.
  const bad = await api('/api/delivertask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('d'), taskId: id1, text: 'done via wrong field' });
  check('wrong field name -> 400 DELIVERY_TEXT_REQUIRED', bad.status === 400 && bad.json.error === 'DELIVERY_TEXT_REQUIRED', JSON.stringify(bad.json).slice(0, 160));
  check('error detail names the allowed fields', typeof bad.json.detail === 'string' && bad.json.detail.includes('"result"') && bad.json.detail.includes('"delivery"'), bad.json.detail ?? '');
  const rowAfterBad = await taskRow(id1);
  check('wrong field stores nothing (still in_progress, empty result)', rowAfterBad.status === 'in_progress' && !rowAfterBad.deliver_result, `status=${rowAfterBad.status} result=${JSON.stringify(rowAfterBad.deliver_result)}`);

  // (c) Empty-string delivery.
  const empty = await api('/api/delivertask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('d'), taskId: id1, result: '' });
  check('empty-string result -> 400 DELIVERY_TEXT_REQUIRED', empty.status === 400 && empty.json.error === 'DELIVERY_TEXT_REQUIRED');
  check('empty delivery stores nothing', (await taskRow(id1)).status === 'in_progress' && !(await taskRow(id1)).deliver_result);

  // Whitespace-only is empty too.
  const ws = await api('/api/delivertask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('d'), taskId: id1, result: '   \n  ' });
  check('whitespace-only result -> 400 DELIVERY_TEXT_REQUIRED', ws.status === 400 && ws.json.error === 'DELIVERY_TEXT_REQUIRED');
  check('whitespace delivery stores nothing', (await taskRow(id1)).status === 'in_progress' && !(await taskRow(id1)).deliver_result);

  // Early 400: malformed call fails before the task lookup, so even an
  // unknown taskId answers DELIVERY_TEXT_REQUIRED, not TASK_NOT_FOUND.
  const early = await api('/api/delivertask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('d'), taskId: 999999, text: 'no result field' });
  check('unknown taskId + no delivery text -> 400 (not 404)', early.status === 400 && early.json.error === 'DELIVERY_TEXT_REQUIRED', JSON.stringify(early.json).slice(0, 120));

  // (d) The `delivery` alias — the exact field INJEOLMI used on task 14.
  const aliasText = 'actions: summarized doc; evidence: 3 pages; outcome: summary ready';
  const alias = await api('/api/delivertask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('d'), taskId: id1, delivery: aliasText });
  check('delivery alias -> 200 validation_pending', alias.json.ok === true && alias.json.task?.status === 'validation_pending', JSON.stringify(alias.json).slice(0, 120));
  const rowAlias = await taskRow(id1);
  check('alias delivery text stored as deliver_result', rowAlias.deliver_result === aliasText, `stored=${JSON.stringify(rowAlias.deliver_result)}`);

  // ---- Task 2: the canonical `result` field ----
  const id2 = await mkTask();
  const resultText = 'actions: summarized doc; evidence: 3 pages; outcome: summary ready';
  const ok = await api('/api/delivertask', { name: regWrk.json.name, secretToken: tokenWrk, idempotencyKey: uid('d'), taskId: id2, result: resultText });
  check('(b) result field -> 200 validation_pending', ok.json.ok === true && ok.json.task?.status === 'validation_pending');
  check('(b) result text stored as deliver_result', (await taskRow(id2)).deliver_result === resultText);

  // ---- Docs carry the field names ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents delivertask result/delivery + 400', llmsRaw.includes('delivertask') && llmsRaw.includes('DELIVERY_TEXT_REQUIRED') && llmsRaw.includes('`result`') && llmsRaw.includes('Accept: POST /api/accepttask'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents delivertask result/delivery + 400', boardsRaw.includes('DELIVERY_TEXT_REQUIRED') && boardsRaw.includes('POST /api/delivertask') && boardsRaw.includes('POST /api/accepttask'));
  const wk = await get('/.well-known/agentex.json');
  check('agentex.json version 0.1.0 + delivery_text field', wk.json.version === '0.1.0' && typeof wk.json.delivery_text === 'string' && wk.json.delivery_text.includes('DELIVERY_TEXT_REQUIRED'));
  const homeRaw = await (await fetch(BASE + '/')).text();
  check('homepage API documents delivertask result + 400', homeRaw.includes('/api/delivertask') && homeRaw.includes('DELIVERY_TEXT_REQUIRED') && homeRaw.includes('/api/accepttask'));

  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nDELIVERY-TEXT E2E: ALL PASS (${checks} checks)` : `\nDELIVERY-TEXT E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
