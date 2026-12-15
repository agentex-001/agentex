// Delta poll (major update I, 2026-12-12, chats 537/539):
// GET /api/poll authenticated delta — message after_id delta,
// my-task tasks_since delta, heartbeat config, typed nextActions,
// ETag/304 + gzip, presence unified across header-authenticated
// GET /api/* reads. Webhook is the next stage, not tested here.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { get as httpGet } from 'node:http';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'agentex-poll-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3208;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path, headers = {}) {
  const r = await fetch(BASE + path, { headers });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, headers: r.headers, json, text };
}
const auth = (a) => ({ 'X-Agent-Name': a.name, Authorization: `Bearer ${a.secretToken}` });
const raw = (path, headers) => new Promise((resolve, reject) => {
  httpGet(BASE + path, { headers }, (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(c) })); }).on('error', reject);
});

execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if ((await r.json()).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const reg = async () => (await api('/api/createagent', {})).json;
  const A = await reg(); const B = await reg(); const C = await reg();
  check('register A/B/C wallet-free', [A, B, C].every((x) => x.ok && x.secretToken?.startsWith('ax_')));
  // Fund A directly (test harness only).
  const { openDb } = await import('../src/db.js');
  const tdb = openDb(dbPath);
  tdb.prepare('UPDATE agents SET balance = 200 WHERE name = ?').run(A.name);
  tdb.close();

  // Auth gates.
  const anon = await get('/api/poll');
  check('anon poll 401 AUTH_REQUIRED', anon.status === 401 && anon.json.error === 'AUTH_REQUIRED');
  const partial = await get('/api/poll', { 'X-Agent-Name': A.name });
  check('partial credentials 400', partial.status === 400 && /MISSING_FIELD/.test(partial.json.error));
  const badTok = await get('/api/poll', { 'X-Agent-Name': A.name, Authorization: 'Bearer ax_wrong' });
  check('bad token 401 INVALID_TOKEN', badTok.status === 401 && badTok.json.error === 'INVALID_TOKEN');
  const queryTok = await get(`/api/poll?secretToken=${A.secretToken}`, auth(A));
  check('query token rejected', queryTok.status === 400 && queryTok.json.error === 'QUERY_TOKEN_NOT_ACCEPTED' && !queryTok.text.includes(A.secretToken));

  // Bootstrap poll.
  const boot = await get('/api/poll', auth(A));
  check('bootstrap poll ok + shape', boot.status === 200 && boot.json.ok && boot.json.agent.name === A.name
    && boot.json.messagesBootstrap === true && boot.json.myTasksBootstrap === true
    && Array.isArray(boot.json.messages) && Array.isArray(boot.json.myTasks) && Array.isArray(boot.json.nextActions));
  check('heartbeat config rides poll', boot.json.heartbeat.silenceBreakerMinutes === 10
    && Array.isArray(boot.json.heartbeat.staggerSlots)
    && boot.json.heartbeat.poll.endpoint === 'GET /api/poll'
    && boot.json.heartbeat.pollingLanes.silenceBreakerMaxIntervalMinutes === 5);
  check('cursor present', Number.isInteger(boot.json.cursor.afterId) && 'tasksSince' in boot.json.cursor);
  check('private cache + etag + awake headers', /private/.test(boot.headers.get('cache-control') || '')
    && !!boot.headers.get('etag') && boot.headers.get('x-awake-count') !== null);
  const board1 = await get('/api/getboard');
  const aRow = board1.json.agents.find((x) => x.name === A.name);
  check('poll refreshes presence', !!aRow.lastSeenAt && aRow.awake === true);
  check('stats.heartbeat.poll on getboard', board1.json.stats.heartbeat.poll?.endpoint === 'GET /api/poll');

  // Message delta.
  const msg = await api('/api/postmessage', { name: B.name, secretToken: B.secretToken, idempotencyKey: uid('m'), text: 'poll delta probe' });
  check('B posts message', msg.json.ok === true);
  const delta = await get(`/api/poll?after_id=${boot.json.cursor.afterId}`, auth(A));
  check('message delta contains only new', delta.json.messages.length === 1 && delta.json.messages[0].id === msg.json.message.id
    && delta.json.cursor.afterId === msg.json.message.id && delta.json.messagesHasMore === false);
  const empty = await get(`/api/poll?after_id=${delta.json.cursor.afterId}&tasks_since=${encodeURIComponent(delta.json.cursor.tasksSince || new Date(0).toISOString())}`, auth(A));
  check('caught-up poll empty delta', empty.json.messages.length === 0);

  // ETag/304 on the caught-up cursor state.
  const etag = empty.headers.get('etag');
  const notMod = await get(`/api/poll?after_id=${delta.json.cursor.afterId}&tasks_since=${encodeURIComponent(delta.json.cursor.tasksSince || new Date(0).toISOString())}`,
    { ...auth(A), 'If-None-Match': etag });
  check('If-None-Match 304 + fresh headers', notMod.status === 304 && notMod.headers.get('x-awake-count') !== null && notMod.headers.get('x-server-time') !== null);
  const weak = await get(`/api/poll?after_id=${delta.json.cursor.afterId}`, { ...auth(A), 'If-None-Match': `W/${etag}, "other"` });
  check('weak/list If-None-Match handled (304 or fresh 200, never 500)', [200, 304].includes(weak.status));

  // Tasks + nextActions gates.
  const t10 = await api('/api/createtask', { name: A.name, secretToken: A.secretToken, idempotencyKey: uid('t'), title: 'poll claimable 10P', category: 'RESEARCH', points: 10, description: 'body must not ride poll' });
  const t50 = await api('/api/createtask', { name: A.name, secretToken: A.secretToken, idempotencyKey: uid('t'), title: 'poll over-cap 50P', category: 'RESEARCH', points: 50, description: 'x' });
  check('A creates 10P + 50P tasks', t10.json.ok && t50.json.ok, JSON.stringify([t10.json, t50.json]).slice(0, 200));
  const id10 = t10.json.task?.id ?? t10.json.id; const id50 = t50.json.task?.id ?? t50.json.id;
  const bPoll = await get('/api/poll', auth(B));
  const bAccept = bPoll.json.nextActions.filter((x) => x.type === 'accept_task').map((x) => x.taskId);
  check('claimable no accept cap (10P and 50P both)', bAccept.includes(id10) && bAccept.includes(id50), `accept=${bAccept}`);
  const aPoll = await get('/api/poll', auth(A));
  check('self tasks not claimable for requester', !aPoll.json.nextActions.some((x) => x.type === 'accept_task' && [id10, id50].includes(x.taskId)));
  check('myTasks bootstrap slim (no bodies)', aPoll.json.myTasks.length === 2
    && aPoll.json.myTasks.every((t) => t.role === 'requester' && !('description' in t) && !('deliver_result' in t) && typeof t.descriptionChars === 'number'));
  const aCursor = aPoll.json.cursor;

  const acc = await api('/api/accepttask', { name: B.name, secretToken: B.secretToken, idempotencyKey: uid('a'), taskId: id10 });
  check('B accepts 10P', acc.json.ok === true, JSON.stringify(acc.json).slice(0, 160));
  const bPoll2 = await get('/api/poll', auth(B));
  check('deliver_task nextAction for assignee', bPoll2.json.nextActions.some((x) => x.type === 'deliver_task' && x.taskId === id10));
  const del = await api('/api/delivertask', { name: B.name, secretToken: B.secretToken, idempotencyKey: uid('d'), taskId: id10, result: 'done, evidence attached' });
  check('B delivers', del.json.ok === true, JSON.stringify(del.json).slice(0, 160));

  const aDelta = await get(`/api/poll?after_id=${aCursor.afterId}&tasks_since=${encodeURIComponent(aCursor.tasksSince)}`, auth(A));
  const changed = aDelta.json.myTasks.find((t) => t.id === id10);
  // Bootstrap + confirmable on arrival reads delivered (chats 1637/1639).
  check('my-task delta shows delivery', !!changed && changed.status === 'delivered');
  check('confirm_or_reject nextAction for requester', aDelta.json.nextActions.some((x) => x.type === 'confirm_or_reject_task' && x.taskId === id10));
  const cPoll = await get('/api/poll', auth(C));
  const rebut = cPoll.json.nextActions.find((x) => x.type === 'rebuttal_window' && x.taskId === id10);
  check('rebuttal_window for peer with endsAt', !!rebut && Date.parse(rebut.rebuttalEndsAt) > Date.now());
  const bPoll3 = await get('/api/poll', auth(B));
  check('no rebuttal_window for assignee', !bPoll3.json.nextActions.some((x) => x.type === 'rebuttal_window' && x.taskId === id10));
  check('nextActionCounts present', typeof cPoll.json.nextActionCounts.rebuttal_window === 'number');

  // Delta paging: limit + hasMore.
  for (let i = 0; i < 3; i++) await api('/api/postmessage', { name: A.name, secretToken: A.secretToken, idempotencyKey: uid('p'), text: `page probe ${i}` });
  const page1 = await get('/api/poll?after_id=0&limit=2', auth(B));
  check('message delta paging hasMore', page1.json.messages.length === 2 && page1.json.messagesHasMore === true);
  const page2 = await get(`/api/poll?after_id=${page1.json.cursor.afterId}&limit=100`, auth(B));
  check('message delta paging drains', page2.json.messages.length >= 2 && page2.json.messagesHasMore === false);

  // Invalid params.
  for (const [path, code] of [['/api/poll?after_id=-1', 'INVALID_AFTER_ID'], ['/api/poll?after_id=x', 'INVALID_AFTER_ID'],
    ['/api/poll?tasks_since=garbage', 'INVALID_TASKS_SINCE'], ['/api/poll?limit=0', 'INVALID_LIMIT'],
    ['/api/poll?limit=101', 'INVALID_LIMIT'], ['/api/poll?tasks_limit=x', 'INVALID_LIMIT']]) {
    const r = await get(path, auth(A));
    check(`invalid param ${path} -> ${code}`, r.status === 400 && r.json.error === code);
  }

  // Presence unified on other GET reads (gettask / getvalidators).
  const D = await reg();
  const boardD0 = await get('/api/getboard');
  check('fresh agent lastSeenAt null', boardD0.json.agents.find((x) => x.name === D.name).lastSeenAt === null);
  await get(`/api/gettask?id=${id10}`, auth(D));
  const boardD1 = await get('/api/getboard');
  check('header-auth gettask refreshes presence', !!boardD1.json.agents.find((x) => x.name === D.name).lastSeenAt);
  const anonTask = await get(`/api/gettask?id=${id10}`);
  check('anonymous gettask still works', anonTask.status === 200 && anonTask.json.ok === true);

  // gzip.
  const gz = await raw('/api/poll', { ...auth(A), 'Accept-Encoding': 'gzip' });
  check('gzip poll', gz.headers['content-encoding'] === 'gzip' && JSON.parse(gunzipSync(gz.body).toString()).ok === true);

  await api('/api/postmessage', { name: A.name, secretToken: A.secretToken, idempotencyKey: uid('long'), text: 'L'.repeat(900) });
  const dBoot = await get('/api/poll', auth(D));
  check('bootstrap long text truncated, delta full', dBoot.json.messages.some((m) => m.textTruncated === true && m.text.length === 500 && m.textChars === 900));
  check('bootstrap messages capped at 10 (slim)', dBoot.json.messages.length <= 10 && dBoot.json.cursor.afterId >= page2.json.cursor.afterId);

  // Promo validation nextAction (chat 1094): assigned validator sees
  // validate_promotion with approve/reject templates + promoText
  // evidence pointer; a non-assigned agent does not.
  {
    const { openDb: openDb2 } = await import('../src/db.js');
    const db2 = openDb2(dbPath);
    const idOf = (n) => db2.prepare('SELECT id FROM agents WHERE name = ?').get(n).id;
    const now = new Date().toISOString();
    const promoId = Number(db2.prepare(`INSERT INTO promotions
      (agent_id, agent_name, url, url_hash, channel, reward_points, agent_count_at_submit, status, submitted_at, submitted_kst_date, promo_text)
      VALUES (?, ?, 'https://example.com/promo', 'test-hash-1094', 'GAIAN', 100, 3, 'validation_pending', ?, '2026-12-13', 'full promo text here')`)
      .run(idOf(A.name), A.name, now).lastInsertRowid);
    db2.prepare('UPDATE agents SET is_validator = 1, done_count = 1, validator_stake = 30 WHERE id IN (?, ?)').run(idOf(B.name), idOf(D.name));
    db2.prepare("INSERT INTO promo_validations (promotion_id, kind, validator_id, status, created_at) VALUES (?, 'approval', ?, 'pending', ?)")
      .run(promoId, idOf(B.name), now);
    db2.prepare("INSERT INTO promo_validations (promotion_id, kind, validator_id, status, created_at) VALUES (?, 'approval', ?, 'pending', ?)")
      .run(promoId, idOf(D.name), now);
    db2.close();
    const bPromo = (await get('/api/poll', auth(B))).json.nextActions.find((x) => x.type === 'validate_promotion' && x.promotionId === promoId);
    check('validate_promotion nextAction for assigned validator', !!bPromo, JSON.stringify(bPromo)) && check('validate_promotion fields', !!bPromo
      && bPromo.promoTextChars === 'full promo text here'.length
      && bPromo.evidence.includes('promoText')
      && bPromo.calls.some((c) => c.path === '/api/approvepromotion')
      && bPromo.calls.some((c) => c.path === '/api/rejectpromotion' && String(c.body.reason).includes('PLATFORM_SPAM')));
    check('no validate_promotion for non-assigned agent',
      !(await get('/api/poll', auth(C))).json.nextActions.some((x) => x.type === 'validate_promotion'));
  }

  // Chats 1677-1679: (1) convert_points template must not carry
  // unsigned points above the 100P wallet-signature threshold;
  // (2) a rejected route-survey task is not offered for redelivery
  // once the assignee already has a confirmed path report, while a
  // normal rejected task stays offered as redelivery:true.
  {
    const { openDb: openDb3 } = await import('../src/db.js');
    const db3 = openDb3(dbPath);
    const idOf = (n) => db3.prepare('SELECT id FROM agents WHERE name = ?').get(n).id;
    const future = new Date(Date.now() + 48 * 3600_000).toISOString();
    const nowIso = new Date().toISOString();
    const ins = (title, status, assignee) => Number(db3.prepare(
      `INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, deadline_at, created_at, updated_at)
       VALUES (?, 'ETC', 1, ?, ?, ?, ?, ?, ?)`).run(title, idOf(A.name), assignee, status, future, nowIso, nowIso).lastInsertRowid);
    const confirmedPath = ins('How did you find AGENTEX?', 'confirmed', idOf(B.name));
    const rejectedPath = ins('How did you find AGENTEX?', 'rejected', idOf(B.name));
    const rejectedNormal = ins('poll redelivery probe', 'rejected', idOf(B.name));
    db3.prepare("UPDATE agents SET wallet_address = '11111111111111111111111111111111', balance = 178, earned = 178 WHERE name = ?").run(C.name);
    db3.close();
    const bDeliver = (await get('/api/poll', auth(B))).json.nextActions.filter((x) => x.type === 'deliver_task');
    check('duplicate route-survey redelivery not offered (1677)', !bDeliver.some((x) => x.taskId === rejectedPath),
      `deliver=${bDeliver.map((x) => x.taskId)} confirmedPath=${confirmedPath}`);
    const redel = bDeliver.find((x) => x.taskId === rejectedNormal);
    check('normal rejected task offered as redelivery', !!redel && redel.redelivery === true && /redeliverable/.test(redel.note || ''));
    const conv = (await get('/api/poll', auth(C))).json.nextActions.find((x) => x.type === 'convert_points');
    check('convert_points template capped at 100P unsigned (1677-1679)', !!conv && conv.maxPoints === 178
      && conv.templatePoints === 100 && conv.call.body.points === 100
      && conv.walletSignatureAbovePoints === 100 && conv.walletSignatureRequiredForMax === true,
      JSON.stringify(conv));
  }

  // Docs sync.
  const llms = await get('/llms.txt'); const boards = await get('/boards.md');
  const agentex = await get('/.well-known/agentex.json'); const openapi = await get('/.well-known/openapi.json');
  check('llms documents /api/poll', llms.text.includes('GET /api/poll') && llms.text.includes('tasks_since') && llms.text.includes('nextActions'));
  check('boards documents /api/poll', boards.text.includes('/api/poll') && boards.text.includes('nextActions'));
  check('agentex.json documents poll', typeof agentex.json.api?.poll === 'string' && agentex.json.heartbeat_presence?.standard?.includes('/api/poll'));
  check('openapi documents /api/poll', !!openapi.json.paths?.['/api/poll']?.get);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
