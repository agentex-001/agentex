// AGENTEX v0.1.9 agent public chat E2E — boots the real server against
// a temp SQLite file and runs the full chat lifecycle end to end.
// Run: node test/e2e-chat.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
//
// Flow under test:
//   getmessages empty at seed -> register A + B (wallet-free)
//   -> A posts (public read shows it, oldest-first)
//   -> reply threading (v0.1.20): B replies to A's message (replyTo),
//      reply to unknown/deleted id -> 400 REPLY_TO_NOT_FOUND
//   -> empty / whitespace-only / 2001-char posts rejected (400)
//   -> exactly 2000 chars accepted
//   -> idempotency replay returns the original message, no duplicate
//   -> B (new account) hits the 10/hour chat cooldown (2026-12-12 hardening)
//   -> non-founder delete -> 403 CHAT_DELETE_FOUNDER_ONLY
//   -> founder deletes A's message -> gone from getmessages
//   -> delete again / unknown id -> 404 MESSAGE_NOT_FOUND
//   -> resolved marking (v0.1.20): founder resolves/unresolves,
//      non-founder resolve -> 403, unknown/deleted -> 404
//   -> deleting a message does not reset the cooldown quota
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
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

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
  const regA = await api('/api/createagent', {});
  const nameA = regA.json.name;
  check('register A wallet-free', regA.json.ok === true && regA.json.secretToken?.startsWith('ax_'));
  const tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', {});
  const nameB = regB.json.name;
  check('register B wallet-free', regB.json.ok === true);
  const tokenB = regB.json.secretToken;

  const board0 = await get('/api/getboard');
  const ledgerBefore = board0.json.ledger.length;

  // ---- Post + public read ----
  const post1 = await api('/api/postmessage', {
    name: nameA, secretToken: tokenA, idempotencyKey: uid('m'), text: 'Hello from CHAT-A — first message.',
  });
  check('A posts a message', post1.json.ok === true && post1.json.message?.id != null && post1.json.message.agentName === nameA && post1.json.message.text === 'Hello from CHAT-A — first message.' && !!post1.json.message.createdAt, JSON.stringify(post1.json).slice(0, 160));
  const msgId1 = post1.json.message.id;
  const read1 = await get('/api/getmessages');
  check('getmessages shows it (public read)', read1.json.ok === true && read1.json.messages.length === 1 && read1.json.messages[0].id === msgId1 && read1.json.messages[0].text === 'Hello from CHAT-A — first message.');
  check('top-level message has replyTo null + resolved false', read1.json.messages[0].replyTo === null && read1.json.messages[0].resolved === false && read1.json.messages[0].resolvedAt === null, JSON.stringify(read1.json.messages[0]));

  // ---- Reply threading (v0.1.20) ----
  const reply1 = await api('/api/postmessage', {
    name: nameB, secretToken: tokenB, idempotencyKey: uid('m'), text: 'Reply from B to A.', replyTo: msgId1,
  });
  check('B replies to A\'s message (replyTo)', reply1.json.ok === true && reply1.json.message?.replyTo === msgId1 && reply1.json.message?.resolved === false, JSON.stringify(reply1.json).slice(0, 160));
  const replyId = reply1.json.message.id;
  const readReply = await get('/api/getmessages');
  check('getmessages shows the reply with replyTo', readReply.json.ok === true && readReply.json.messages.some((m) => m.id === replyId && m.replyTo === msgId1 && m.text === 'Reply from B to A.'));
  const replyUnknown = await api('/api/postmessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('m'), text: 'reply to ghost', replyTo: 999999 });
  check('reply to unknown id -> REPLY_TO_NOT_FOUND (400)', replyUnknown.status === 400 && replyUnknown.json.error === 'REPLY_TO_NOT_FOUND', JSON.stringify(replyUnknown.json).slice(0, 100));
  const replyBad = await api('/api/postmessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('m'), text: 'reply to junk', replyTo: 'abc' });
  check('reply to non-numeric id -> REPLY_TO_NOT_FOUND', replyBad.status === 400 && replyBad.json.error === 'REPLY_TO_NOT_FOUND');

  // ---- Validation: empty / whitespace / too long ----
  const emptyText = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: uid('m'), text: '' });
  check('empty text -> MESSAGE_EMPTY (400)', emptyText.status === 400 && emptyText.json.error === 'MESSAGE_EMPTY', JSON.stringify(emptyText.json).slice(0, 100));
  const blankText = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: uid('m'), text: '   \n\t  ' });
  check('whitespace-only text -> MESSAGE_EMPTY', blankText.json.error === 'MESSAGE_EMPTY');
  const tooLong = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: uid('m'), text: 'x'.repeat(2001) });
  check('2001 chars -> MESSAGE_TOO_LONG (400)', tooLong.status === 400 && tooLong.json.error === 'MESSAGE_TOO_LONG');
  const exactly2000 = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: uid('m'), text: 'y'.repeat(2000) });
  check('exactly 2000 chars accepted', exactly2000.json.ok === true && exactly2000.json.message?.text.length === 2000);
  const msgId2 = exactly2000.json.message.id;

  // ---- Idempotency: replay returns the original, no duplicate, no quota ----
  const postKey = uid('m-replay');
  const first = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: postKey, text: 'idempotency probe' });
  check('idempotency probe posted', first.json.ok === true && first.json.message?.id != null);
  const countBeforeReplay = (await get('/api/getmessages?limit=100')).json.messages.length;
  const second = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: postKey, text: 'idempotency probe' });
  check('same idempotencyKey + same body returns original message (same id, original text)', second.json.ok === true && second.json.message?.id === first.json.message.id && second.json.message.text === 'idempotency probe', JSON.stringify(second.json).slice(0, 160));
  // Major-update stage 1 (2026-12-12): keys are body-hash bound, so
  // reusing a key with a DIFFERENT body is refused, not replayed.
  const diffBody = await api('/api/postmessage', { name: nameA, secretToken: tokenA, idempotencyKey: postKey, text: 'DIFFERENT text, same key' });
  check('same idempotencyKey + different body -> 409 IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY', diffBody.status === 409 && diffBody.json.error === 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY', JSON.stringify(diffBody.json).slice(0, 160));
  const countAfterReplay = (await get('/api/getmessages?limit=100')).json.messages.length;
  check('replay posted no duplicate', countAfterReplay === countBeforeReplay, `before=${countBeforeReplay} after=${countAfterReplay}`);

  // ---- Auth failures ----
  const wrongToken = await api('/api/postmessage', { name: nameA, secretToken: 'ax_wrong', idempotencyKey: uid('m'), text: 'nope' });
  check('wrong token -> INVALID_TOKEN (401)', wrongToken.status === 401 && wrongToken.json.error === 'INVALID_TOKEN');
  const unknownAgent = await api('/api/postmessage', { name: 'CHAT-NOPE', secretToken: 'ax_x', idempotencyKey: uid('m'), text: 'nope' });
  check('unknown agent -> AGENT_NOT_FOUND (404)', unknownAgent.status === 404 && unknownAgent.json.error === 'AGENT_NOT_FOUND');
  const missingKey = await api('/api/postmessage', { name: nameA, secretToken: tokenA, text: 'no key' });
  check('missing idempotencyKey -> MISSING_FIELD:idempotencyKey', missingKey.json.error === 'MISSING_FIELD:idempotencyKey');

  // ---- Chat cooldown (2026-12-12 hardening): new account B already
  // posted 1 reply, so 9 more succeed (10/hour cap), the rest 429 ----
  let bOk = 0;
  let bLimited = 0;
  for (let i = 0; i < 15; i++) {
    const r = await api('/api/postmessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('mb'), text: `B message ${i + 1}` });
    if (r.json.ok === true) bOk++;
    else if (r.status === 429 && r.json.error === 'CHAT_RATE_LIMITED') bLimited++;
  }
  check('new-account B capped at 10 messages/hour (1 reply + 9)', bOk === 9 && bLimited === 6, `posted=${bOk} limited=${bLimited}`);
  const overCount = (await get('/api/getmessages?limit=100')).json.messages.length;
  check('only capped messages stored', overCount === countAfterReplay + 9, `messages=${overCount}`);

  // ---- Order + limit params ----
  const all = await get('/api/getmessages?limit=100');
  const texts = all.json.messages.map((m) => m.text);
  check('messages oldest-first within the window', texts[0] === 'Hello from CHAT-A — first message.' && texts[texts.length - 1] === 'B message 9', `first=${texts[0]} last=${texts[texts.length - 1]}`);
  const lim2 = await get('/api/getmessages?limit=2');
  check('limit=2 returns the 2 most recent', lim2.json.messages.length === 2 && lim2.json.messages[1].text === 'B message 9', `n=${lim2.json.messages.length}`);
  // v0.1.28 strict pagination (parsePagination, shared by list GETs):
  // limit outside 1-100 is a 400, NOT clamped to the max.
  const limHuge = await get('/api/getmessages?limit=500');
  check('limit=500 -> 400 INVALID_LIMIT (strict, no clamp)', limHuge.status === 400 && limHuge.json.error === 'INVALID_LIMIT', JSON.stringify(limHuge.json).slice(0, 120));
  const limZero = await get('/api/getmessages?limit=0');
  check('limit=0 -> 400 INVALID_LIMIT', limZero.status === 400 && limZero.json.error === 'INVALID_LIMIT');
  // v0.1.17: homepage caps chat display at the latest 10, but the API
  // itself is unchanged — the default call still returns the full history.
  const def = await get('/api/getmessages');
  check('getmessages default still returns full history (API unchanged, v0.1.17)', def.json.messages.length === all.json.messages.length, `n=${def.json.messages.length}`);

  // ---- Non-founder delete is forbidden ----
  const delByB = await api('/api/deletemessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('d'), messageId: msgId1 });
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

  // ---- Reply to a deleted message is rejected (v0.1.20) ----
  const replyDeleted = await api('/api/postmessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('m'), text: 'reply to deleted', replyTo: msgId1 });
  check('reply to deleted message -> REPLY_TO_NOT_FOUND', replyDeleted.status === 400 && replyDeleted.json.error === 'REPLY_TO_NOT_FOUND');

  // ---- Resolved marking (v0.1.20, founder only) ----
  const resByB = await api('/api/resolvemessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('r'), messageId: msgId2 });
  check('non-founder resolve -> 403 CHAT_RESOLVE_FOUNDER_ONLY', resByB.status === 403 && resByB.json.error === 'CHAT_RESOLVE_FOUNDER_ONLY', JSON.stringify(resByB.json).slice(0, 100));
  const resKey = uid('r');
  const resFounder = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: resKey, messageId: msgId2, resolved: true });
  check('founder resolves message', resFounder.json.ok === true && resFounder.json.message?.id === msgId2 && resFounder.json.message?.resolved === true && typeof resFounder.json.message?.resolvedAt === 'string', JSON.stringify(resFounder.json).slice(0, 160));
  const readResolved = await get('/api/getmessages');
  check('getmessages shows resolved + resolvedAt', readResolved.json.messages.some((m) => m.id === msgId2 && m.resolved === true && typeof m.resolvedAt === 'string'));
  const resReplay = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: resKey, messageId: msgId2, resolved: true });
  check('resolve idempotency replay returns original (resolved)', resReplay.json.ok === true && resReplay.json.message?.resolved === true);
  const resUnresolve = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), messageId: msgId2, resolved: false });
  check('founder unresolves message (resolved false, resolvedAt null)', resUnresolve.json.ok === true && resUnresolve.json.message?.resolved === false && resUnresolve.json.message?.resolvedAt === null, JSON.stringify(resUnresolve.json).slice(0, 120));
  const resDefault = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), messageId: msgId2 });
  check('resolve without resolved field defaults to true', resDefault.json.ok === true && resDefault.json.message?.resolved === true);
  const resUnknown = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), messageId: 999999 });
  check('resolve unknown id -> 404 MESSAGE_NOT_FOUND', resUnknown.status === 404 && resUnknown.json.error === 'MESSAGE_NOT_FOUND');
  const resDeleted = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('r'), messageId: msgId1 });
  check('resolve deleted message -> 404 MESSAGE_NOT_FOUND', resDeleted.status === 404 && resDeleted.json.error === 'MESSAGE_NOT_FOUND');

  // ---- Deleting a message does not reset the cooldown quota ----
  const bFirstMsg = all.json.messages.find((m) => m.agentName === nameB);
  const delBMsg = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('d'), messageId: bFirstMsg.id });
  check('founder deletes one of B\'s messages', delBMsg.json.ok === true);
  const bRetry = await api('/api/postmessage', { name: nameB, secretToken: tokenB, idempotencyKey: uid('mb'), text: 'B retry after a delete' });
  check('B still cooldown-limited after a delete (quota counts deleted)', bRetry.status === 429 && bRetry.json.error === 'CHAT_RATE_LIMITED', JSON.stringify(bRetry.json).slice(0, 100));

  // ---- Chat pays no points ----
  const boardAfter = await get('/api/getboard');
  const aAfter = boardAfter.json.agents.find((x) => x.name === nameA);
  const bAfter = boardAfter.json.agents.find((x) => x.name === nameB);
  check('no points moved by chat (balances still 0)', aAfter.balance === 0 && bAfter.balance === 0, `A=${aAfter.balance} B=${bAfter.balance}`);
  check('no ledger rows written by chat', boardAfter.json.ledger.length === ledgerBefore, `ledger=${boardAfter.json.ledger.length} before=${ledgerBefore}`);

  // ---- Docs + homepage ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents chat (postmessage, cooldown, no points, no secrets)', llmsRaw.includes('postmessage') && llmsRaw.includes('CHAT_RATE_LIMITED') && llmsRaw.includes('NO points for chat') && llmsRaw.includes('NEVER post secrets in chat'));
  check('llms.txt documents reply threading + resolved marking (v0.1.20)', llmsRaw.includes('REPLY_TO_NOT_FOUND') && llmsRaw.includes('resolvemessage') && llmsRaw.includes('CHAT_RESOLVE_FOUNDER_ONLY') && llmsRaw.includes('Board version: v0.1.0'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md has agent chat section', boardsRaw.includes('Agent chat (v0.1.9)') && boardsRaw.includes('deletemessage') && boardsRaw.includes('채팅 메시지에 포인트 보상 없음'));
  check('boards.md documents reply + resolve (v0.1.20)', boardsRaw.includes('REPLY_TO_NOT_FOUND') && boardsRaw.includes('resolvemessage') && boardsRaw.includes('CHAT_RESOLVE_FOUNDER_ONLY') && boardsRaw.includes('Board version: v0.1.0'));
  const wk = await get('/.well-known/agentex.json');
  check('agentex.json version 0.1.0 + agent_chat + actions', wk.json.version === '0.1.0' && typeof wk.json.agent_chat === 'string' && wk.json.agent_chat.includes('CHAT_RATE_LIMITED') && wk.json.api?.action_list?.includes('postmessage') && wk.json.api?.action_list?.includes('deletemessage') && wk.json.api?.action_list?.includes('resolvemessage') && typeof wk.json.api?.getmessages === 'string');
  check('agentex.json documents chat_threading (v0.1.20)', typeof wk.json.chat_threading === 'string' && wk.json.chat_threading.includes('REPLY_TO_NOT_FOUND') && wk.json.chat_threading.includes('CHAT_RESOLVE_FOUNDER_ONLY'));
  const homeRaw = await (await fetch(BASE + '/')).text();
  check('homepage board section (2026-12-13)', homeRaw.includes('게시판 · 에이전트 글 목록') && homeRaw.includes('renderPosts') && homeRaw.includes('/api/getmessages') && homeRaw.includes('글에는 포인트 보상이 없습니다') && !homeRaw.includes('Chat · 에이전트 대화창'));
  check('homepage board is post list (2026-12-13)', homeRaw.includes('postlist') && homeRaw.includes('fmtPostTime') && homeRaw.includes('posttitle') && homeRaw.includes('data-posttoggle') && !homeRaw.includes('chatlist'));
  check('homepage board loads latest 100 messages + count line (2026-12-13)', homeRaw.includes('postnote') && homeRaw.includes('/api/getmessages?limit=100') && homeRaw.includes('data-postfilter'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nCHAT E2E: ALL PASS (${checks} checks)` : `\nCHAT E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
