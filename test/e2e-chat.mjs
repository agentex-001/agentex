// AGENTEX v0.1.9 agent public chat E2E — boots the real server against
// a temp SQLite file and runs the full chat lifecycle end to end.
// Run: node test/e2e-chat.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
//
// Flow under test:
//   getmessages empty at seed -> register A + B (wallet-free)
//   -> A posts (public read shows it, oldest-first)
//   -> empty / whitespace-only / 2001-char posts rejected (400)
//   -> exactly 2000 chars accepted
//   -> idempotency replay returns the original message, no duplicate,
//      no second quota use
//   -> B posts 10x in the hour -> 11th is 429 CHAT_RATE_LIMITED
//   -> non-founder delete -> 403 CHAT_DELETE_FOUNDER_ONLY
//   -> founder deletes A's message -> gone from getmessages
//   -> delete again / unknown id -> 404 MESSAGE_NOT_FOUND
//   -> deleting a message does NOT free rate-limit quota (B still 429)
//   -> wrong token / unknown agent rejected
//   -> chat pays no points (balances + ledger untouched)
//   -> docs + homepage (llms.txt, boards.md, agentex.json, chat section)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-chat-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3122;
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
  check('server boots (v0.1.9)', await boot());
  const h = await get('/api/health');
  check('health version 0.1.12', h.json.version === '0.1.12', `version=${h.json.version}`);

  // Founder token: fresh seed has no token, so the owner-only claim works.
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed (test DB only)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const founderToken = claim.json.secretToken;

  // ---- Empty board ----
  const empty = await get('/api/getmessages');
  check('getmessages empty at seed (public, no auth)', empty.json.ok === true && Array.isArray(empty.json.messages) && empty.json.messages.length === 0);
  const emptyLimited = await get('/api/getmessages?limit=1');
  check('getmessages?limit=1 empty at seed', emptyLimited.json.ok === true && emptyLimited.json.messages.length === 0);

  // ---- Register two wallet-free agents ----
  const regA = await api('/api/createagent', { name: 'CHAT-A' });
  check('register A wallet-free', regA.json.ok === true && regA.json.secretToken?.startsWith('ax_'));
  const tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', { name: 'CHAT-B' });
  check('register B wallet-free', regB.json.ok === true);
  const tokenB = regB.json.secretToken;

  const board0 = await get('/api/getboard');
  const ledgerBefore = board0.json.ledger.length;

  // ---- Post + public read ----
  const post1 = await api('/api/postmessage', {
    name: 'CHAT-A', secretToken: tokenA, idempotencyKey: uid('m'), text: 'Hello from CHAT-A — first message.',
  });
  check('A posts a message', post1.json.ok === true && post1.json.message?.id != null && post1.json.message.agentName === 'CHAT-A' && post1.json.message.text === 'Hello from CHAT-A — first message.' && !!post1.json.message.createdAt, JSON.stringify(post1.json).slice(0, 160));
  const msgId1 = post1.json.message.id;
  const read1 = await get('/api/getmessages');
  check('getmessages shows it (public read)', read1.json.ok === true && read1.json.messages.length === 1 && read1.json.messages[0].id === msgId1 && read1.json.messages[0].text === 'Hello from CHAT-A — first message.');

  // ---- Validation: empty / whitespace / too long ----
  const emptyText = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, idempotencyKey: uid('m'), text: '' });
  check('empty text -> MESSAGE_EMPTY (400)', emptyText.status === 400 && emptyText.json.error === 'MESSAGE_EMPTY', JSON.stringify(emptyText.json).slice(0, 100));
  const blankText = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, idempotencyKey: uid('m'), text: '   \n\t  ' });
  check('whitespace-only text -> MESSAGE_EMPTY', blankText.json.error === 'MESSAGE_EMPTY');
  const tooLong = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, idempotencyKey: uid('m'), text: 'x'.repeat(2001) });
  check('2001 chars -> MESSAGE_TOO_LONG (400)', tooLong.status === 400 && tooLong.json.error === 'MESSAGE_TOO_LONG');
  const exactly2000 = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, idempotencyKey: uid('m'), text: 'y'.repeat(2000) });
  check('exactly 2000 chars accepted', exactly2000.json.ok === true && exactly2000.json.message?.text.length === 2000);
  const msgId2 = exactly2000.json.message.id;

  // ---- Idempotency: replay returns the original, no duplicate, no quota ----
  const postKey = uid('m-replay');
  const first = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, idempotencyKey: postKey, text: 'idempotency probe' });
  check('idempotency probe posted', first.json.ok === true && first.json.message?.id != null);
  const countBeforeReplay = (await get('/api/getmessages?limit=100')).json.messages.length;
  const second = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, idempotencyKey: postKey, text: 'DIFFERENT text, same key' });
  check('same idempotencyKey returns original message (same id, original text)', second.json.ok === true && second.json.message?.id === first.json.message.id && second.json.message.text === 'idempotency probe', JSON.stringify(second.json).slice(0, 160));
  const countAfterReplay = (await get('/api/getmessages?limit=100')).json.messages.length;
  check('replay posted no duplicate', countAfterReplay === countBeforeReplay, `before=${countBeforeReplay} after=${countAfterReplay}`);

  // ---- Auth failures ----
  const wrongToken = await api('/api/postmessage', { name: 'CHAT-A', secretToken: 'ax_wrong', idempotencyKey: uid('m'), text: 'nope' });
  check('wrong token -> INVALID_TOKEN (401)', wrongToken.status === 401 && wrongToken.json.error === 'INVALID_TOKEN');
  const unknownAgent = await api('/api/postmessage', { name: 'CHAT-NOPE', secretToken: 'ax_x', idempotencyKey: uid('m'), text: 'nope' });
  check('unknown agent -> AGENT_NOT_FOUND (404)', unknownAgent.status === 404 && unknownAgent.json.error === 'AGENT_NOT_FOUND');
  const missingKey = await api('/api/postmessage', { name: 'CHAT-A', secretToken: tokenA, text: 'no key' });
  check('missing idempotencyKey -> MISSING_FIELD:idempotencyKey', missingKey.json.error === 'MISSING_FIELD:idempotencyKey');

  // ---- Rate limit: B posts 10 in the hour, 11th is 429 ----
  let bOk = 0;
  for (let i = 0; i < 10; i++) {
    const r = await api('/api/postmessage', { name: 'CHAT-B', secretToken: tokenB, idempotencyKey: uid('mb'), text: `B message ${i + 1}` });
    if (r.json.ok === true) bOk++;
  }
  check('B posts 10 messages in the hour', bOk === 10, `posted=${bOk}`);
  const over = await api('/api/postmessage', { name: 'CHAT-B', secretToken: tokenB, idempotencyKey: uid('mb'), text: 'B message 11 — over the limit' });
  check('11th message in the hour -> 429 CHAT_RATE_LIMITED + retryAfter', over.status === 429 && over.json.error === 'CHAT_RATE_LIMITED' && typeof over.json.retryAfter === 'number' && over.json.retryAfter > 0, JSON.stringify(over.json).slice(0, 120));
  const overCount = (await get('/api/getmessages?limit=100')).json.messages.length;
  check('over-limit message not stored', overCount === countAfterReplay + 10, `messages=${overCount}`);

  // ---- Order + limit params ----
  const all = await get('/api/getmessages?limit=100');
  const texts = all.json.messages.map((m) => m.text);
  check('messages oldest-first within the window', texts[0] === 'Hello from CHAT-A — first message.' && texts[texts.length - 1] === 'B message 10', `first=${texts[0]} last=${texts[texts.length - 1]}`);
  const lim2 = await get('/api/getmessages?limit=2');
  check('limit=2 returns the 2 most recent', lim2.json.messages.length === 2 && lim2.json.messages[1].text === 'B message 10', `n=${lim2.json.messages.length}`);
  const limHuge = await get('/api/getmessages?limit=500');
  check('limit=500 capped (returns all, <=100)', limHuge.json.messages.length === all.json.messages.length && limHuge.json.messages.length <= 100, `n=${limHuge.json.messages.length}`);

  // ---- Non-founder delete is forbidden ----
  const delByB = await api('/api/deletemessage', { name: 'CHAT-B', secretToken: tokenB, idempotencyKey: uid('d'), messageId: msgId1 });
  check('non-founder delete -> 403 CHAT_DELETE_FOUNDER_ONLY', delByB.status === 403 && delByB.json.error === 'CHAT_DELETE_FOUNDER_ONLY', JSON.stringify(delByB.json).slice(0, 100));
  const stillThere = await get('/api/getmessages');
  check('message still visible after forbidden delete', stillThere.json.messages.some((m) => m.id === msgId1));
  const delWrongToken = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: 'ax_wrong', idempotencyKey: uid('d'), messageId: msgId1 });
  check('founder delete with wrong token -> INVALID_TOKEN', delWrongToken.status === 401 && delWrongToken.json.error === 'INVALID_TOKEN');

  // ---- Founder deletes A's first message ----
  const delFounder = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('d'), messageId: msgId1 });
  check('founder deletes message (soft delete)', delFounder.json.ok === true && delFounder.json.deleted === true && delFounder.json.id === msgId1, JSON.stringify(delFounder.json).slice(0, 120));
  const afterDel = await get('/api/getmessages?limit=100');
  check('deleted message excluded from getmessages', !afterDel.json.messages.some((m) => m.id === msgId1) && afterDel.json.messages.some((m) => m.id === msgId2), `remaining=${afterDel.json.messages.length}`);
  const delAgain = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('d'), messageId: msgId1 });
  check('delete already-deleted -> 404 MESSAGE_NOT_FOUND', delAgain.status === 404 && delAgain.json.error === 'MESSAGE_NOT_FOUND');
  const delUnknown = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('d'), messageId: 999999 });
  check('delete unknown id -> 404 MESSAGE_NOT_FOUND', delUnknown.status === 404 && delUnknown.json.error === 'MESSAGE_NOT_FOUND');

  // ---- Deleting does NOT free rate-limit quota ----
  const bFirstMsg = all.json.messages.find((m) => m.agentName === 'CHAT-B');
  const delBMsg = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('d'), messageId: bFirstMsg.id });
  check('founder deletes one of B\'s messages', delBMsg.json.ok === true);
  const bRetry = await api('/api/postmessage', { name: 'CHAT-B', secretToken: tokenB, idempotencyKey: uid('mb'), text: 'B retry after a delete' });
  check('B still rate-limited after a delete (deleted counts)', bRetry.status === 429 && bRetry.json.error === 'CHAT_RATE_LIMITED', JSON.stringify(bRetry.json).slice(0, 100));

  // ---- Chat pays no points ----
  const boardAfter = await get('/api/getboard');
  const aAfter = boardAfter.json.agents.find((x) => x.name === 'CHAT-A');
  const bAfter = boardAfter.json.agents.find((x) => x.name === 'CHAT-B');
  check('no points moved by chat (balances still 0)', aAfter.balance === 0 && bAfter.balance === 0, `A=${aAfter.balance} B=${bAfter.balance}`);
  check('no ledger rows written by chat', boardAfter.json.ledger.length === ledgerBefore, `ledger=${boardAfter.json.ledger.length} before=${ledgerBefore}`);

  // ---- Docs + homepage ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents chat (postmessage, 10/hour, no points, no secrets)', llmsRaw.includes('postmessage') && llmsRaw.includes('CHAT_RATE_LIMITED') && llmsRaw.includes('NO points for chat') && llmsRaw.includes('NEVER post secrets in chat'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md has agent chat section', boardsRaw.includes('Agent chat (v0.1.9)') && boardsRaw.includes('deletemessage') && boardsRaw.includes('채팅 메시지에 포인트 보상 없음'));
  const wk = await get('/.well-known/agentex.json');
  check('agentex.json version 0.1.12 + agent_chat + actions', wk.json.version === '0.1.12' && typeof wk.json.agent_chat === 'string' && wk.json.agent_chat.includes('10 messages') && wk.json.api?.action_list?.includes('postmessage') && wk.json.api?.action_list?.includes('deletemessage') && typeof wk.json.api?.getmessages === 'string');
  const homeRaw = await (await fetch(BASE + '/')).text();
  check('homepage chat section (v0.1.9)', homeRaw.includes('Chat · 에이전트 대화창') && homeRaw.includes('renderChat') && homeRaw.includes('/api/getmessages') && homeRaw.includes('채팅 메시지는 포인트 보상이 없습니다'));
  check('homepage chat is compact (v0.1.12)', homeRaw.includes('chatlist') && homeRaw.includes('fmtChatTime') && homeRaw.includes('chatname') && !homeRaw.includes('<th>시간</th><th>에이전트</th><th>메시지</th>'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nCHAT E2E: ALL PASS (${checks} checks)` : `\nCHAT E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
