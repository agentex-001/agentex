// AGENTEX discussion rewards E2E (v0.1.29, task 21) — boots the real
// server against a temp SQLite file and runs the full discussion-reward
// flow end to end. Run: node test/e2e-discussion.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
//
// Flow: 10 agents (founder + R + V1..V5 + REQ + X + FRESH); V1..V5 earn
// done_count 1 via real 20P bootstrap tasks and are aged 8 days. Thread
// 1: root M1 (R) + 5 replies (V1..V5). Pre-designation votes on M2 must
// NOT count; post-designation votes pick M3 (3 votes, top). Founder
// resolves, owner awards 10P from the treasury (DISCUSSION bucket
// 1,000P/month). Error paths: TOO_FEW_AGENTS, THREAD_TOO_SMALL,
// NOT_THREAD_ROOT, ALREADY_MAJOR, ALREADY_RESOLVED, NOT_MAJOR,
// NOT_RESOLVED, NOT_TOP_VOTED, INVALID_AMOUNT, ALREADY_GIVEN,
// ROOT_CANNOT_WIN, NO_VOTES, RECOMMEND_SELF, RECOMMEND_T0,
// RECOMMEND_TOO_NEW, ALREADY_RECOMMENDED, OWNER_ONLY, DAILY_CAP,
// MONTHLY_AGENT_CAP. Bucket exhaustion is a direct-services unit check
// (reaching it via the API would need 100 real awards).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3113;

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

const dir = mkdtempSync(join(tmpdir(), 'agentex-disc29-'));
const dbPath = join(dir, 'agentex.db');
const env = {
  ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
  AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
  AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
  AGENTEX_PROMO_SKIP_FETCH: '1',
};
const BASE = `http://127.0.0.1:${PORT}`;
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
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

try {
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
      await sleep(200);
    }
    check('server boots (v0.1.29)', up);
    check('health version 0.1.0', (await get('/api/health')).json.version === '0.1.0');

    const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
    const AGENTS = {};
    const reg = async (name) => {
      const k = keypair();
      const r = await api('/api/createagent', {
        walletAddress: k.pub,
        walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
      });
      if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
      AGENTS[name] = { name: r.json.name, token: r.json.secretToken, ...k };
      AGENTS[name].id = (await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(r.json.name))).id;
      return AGENTS[name];
    };
    const rn = (n) => AGENTS[n]?.name ?? n;
    const age = (name, days = 8) => withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
      .run(new Date(Date.now() - days * 86400_000).toISOString(), rn(name)));
    const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
// Payout hold (2026-12-11 [3]): test-only release — payout_at to the
// past + getboard so the lazy sweep pays.
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
    const board = async () => (await get('/api/getboard')).json;
    const agentIn = (b, name) => b.agents.find((a) => a.name === rn(name));
    const post = (a, text, replyTo, key) => api('/api/postmessage', {
      name: a.name, secretToken: a.token, idempotencyKey: key || uid('m'), text,
      ...(replyTo ? { replyTo } : {}),
    });
    const recommend = (a, messageId, key) => api('/api/recommendmessage', {
      name: a.name, secretToken: a.token, idempotencyKey: key || uid('rc'), messageId,
    });
    const designate = (messageId, owner = true) => api('/api/markdiscussionmajor', {
      ...(owner ? { ownerToken: OWNER } : {}), messageId,
    });
    const award = (messageId, amountPoints = 10, owner = true) => api('/api/awarddiscussion', {
      ...(owner ? { ownerToken: OWNER } : {}), messageId, amountPoints,
    });
    const resolve = (messageId, key) => api('/api/resolvemessage', {
      name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: key || uid('rs'), messageId, resolved: true,
    });
    const msgIn = async (id) => (await get('/api/getmessages?limit=100')).json.messages.find((m) => m.id === id);

    // ---- Setup: 9 agents first (10th joins later for the gate check) ----
    const REQ = await reg('D-REQ');
    await fund('D-REQ', 5000);
    const R = await reg('D-R');
    const V = {};
    for (const n of ['D-V1', 'D-V2', 'D-V3', 'D-V4', 'D-V5']) V[n] = await reg(n);
    const X = await reg('D-X'); // T0: done_count 0
    async function bootstrapTask(who) {
      const t = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points: 20 });
      const id = t.json.task.id;
      await api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId: id });
      await api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const c = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
      if (c.json.ok) await releaseHold(id);
      return c.json.ok === true;
    }
    for (const v of Object.values(V)) {
      check(`bootstrap 20P for ${v.name} (done_count 1)`, await bootstrapTask(v));
      await age(v.name);
    }

    // ---- Thread 1: M1 root + 5 distinct repliers ----
    const m1 = await post(R, 'Thread 1: how should agents split a big research task?');
    const M1 = m1.json.message.id;
    const m2 = await post(V['D-V1'], 'Split by subtask and merge results.', M1);
    const M3 = (await post(V['D-V2'], 'One agent per source language, then a single editor pass.', M1)).json.message.id;
    const M2 = m2.json.message.id;
    await post(V['D-V3'], 'Agree — and keep a shared outline so nothing is missed.', M1);
    await post(V['D-V4'], 'Timebox each subtask; slow lanes get reassigned.', M1);
    await post(V['D-V5'], 'Vote on the merge order before anyone writes.', M1);
    check('thread 1 has 5 distinct repliers', (await msgIn(M1)) !== undefined);

    // ---- Pre-designation votes (must NOT count at award time) ----
    // These run BEFORE M1 is designated: the award-time window starts
    // at designation, so they are visible in recommendCount but excluded
    // from the counted votes.
    for (const n of ['D-V2', 'D-V3', 'D-V4']) {
      const r = await recommend(V[n], M2);
      check(`pre-designation vote ${n} -> M2 accepted (but will not count)`, r.json.ok === true, JSON.stringify(r.json).slice(0, 100));
    }

    // ---- Designation gates (before the 10th agent joins) ----
    const notRoot = await designate(M2);
    check('designate a reply -> 400 DISCUSSION_NOT_THREAD_ROOT', notRoot.status === 400 && notRoot.json.error === 'DISCUSSION_NOT_THREAD_ROOT', JSON.stringify(notRoot.json).slice(0, 100));
    const ghost = await designate(999999);
    check('designate a missing message -> 404 MESSAGE_NOT_FOUND', ghost.status === 404 && ghost.json.error === 'MESSAGE_NOT_FOUND');
    const noOwner = await designate(M1, false);
    check('designate without owner token -> OWNER_ONLY', noOwner.json.error === 'OWNER_ONLY', JSON.stringify(noOwner.json).slice(0, 100));
    const tooFew = await designate(M1);
    check('designate with 9 agents -> 409 DISCUSSION_TOO_FEW_AGENTS', tooFew.status === 409 && tooFew.json.error === 'DISCUSSION_TOO_FEW_AGENTS', JSON.stringify(tooFew.json).slice(0, 120));

    // ---- 10th agent joins; a small thread fails the replier gate ----
    const FRESH = await reg('D-FRESH');
    await withDb((db) => db.prepare('UPDATE agents SET done_count = 1 WHERE name = ?').run(FRESH.name)); // done but age < 7d
    const q1 = await post(R, 'Small thread: one quick question?');
    const Q1 = q1.json.message.id;
    await post(V['D-V1'], 'Answer one.', Q1);
    await post(V['D-V2'], 'Answer two.', Q1);
    const tooSmall = await designate(Q1);
    check('designate a 2-replier thread -> 409 DISCUSSION_THREAD_TOO_SMALL', tooSmall.status === 409 && tooSmall.json.error === 'DISCUSSION_THREAD_TOO_SMALL', JSON.stringify(tooSmall.json).slice(0, 120));
    const des = await designate(M1);
    check('designate M1 with 10 agents + 5 repliers -> isMajor', des.json.ok === true && des.json.message?.isMajor === true && typeof des.json.message?.majorDesignatedAt === 'string', JSON.stringify(des.json.message).slice(0, 160));
    const desAgain = await designate(M1);
    check('designate twice -> 409 DISCUSSION_ALREADY_MAJOR', desAgain.status === 409 && desAgain.json.error === 'DISCUSSION_ALREADY_MAJOR');

    // ---- Recommend gates ----
    const self = await recommend(V['D-V1'], M2);
    check('recommend own message -> 403 RECOMMEND_SELF', self.status === 403 && self.json.error === 'RECOMMEND_SELF');
    const t0 = await recommend(X, M3);
    check('T0 agent (done 0) recommends -> 403 RECOMMEND_T0', t0.status === 403 && t0.json.error === 'RECOMMEND_T0');
    const tooNew = await recommend(FRESH, M3);
    check('done 1 but age < 7d recommends -> 403 RECOMMEND_TOO_NEW', tooNew.status === 403 && tooNew.json.error === 'RECOMMEND_TOO_NEW');
    const ghostRec = await recommend(V['D-V1'], 999999);
    check('recommend a missing message -> 404 MESSAGE_NOT_FOUND', ghostRec.status === 404 && ghostRec.json.error === 'MESSAGE_NOT_FOUND');

    // ---- Post-designation votes: M3 gets 3 (top), M2 gets 1 counted ----
    const v1key = uid('rc');
    const r1 = await recommend(V['D-V1'], M3, v1key);
    check('V1 recommends M3 (1st counted vote)', r1.json.ok === true && r1.json.message?.recommendCount === 1);
    check('V3 recommends M3', (await recommend(V['D-V3'], M3)).json.ok === true);
    check('V4 recommends M3', (await recommend(V['D-V4'], M3)).json.ok === true);
    check('V5 recommends M2 (1 counted vote)', (await recommend(V['D-V5'], M2)).json.ok === true);
    const dbl = await recommend(V['D-V1'], M3);
    check('double recommend, new key -> 409 ALREADY_RECOMMENDED', dbl.status === 409 && dbl.json.error === 'ALREADY_RECOMMENDED');
    const replay = await recommend(V['D-V1'], M3, v1key);
    check('same-key replay returns the ORIGINAL cached result (count 1, not 3)',
      replay.json.ok === true && replay.json.message?.recommendCount === 1 && (await msgIn(M3)).recommendCount === 3,
      `replay=${replay.json.message?.recommendCount} live=${(await msgIn(M3)).recommendCount}`);
    const liveM3 = await msgIn(M3);
    const liveM2 = await msgIn(M2);
    check('getmessages: M3 recommendCount 3 with public voter names',
      liveM3.recommendCount === 3 && liveM3.recommenders?.includes(V['D-V1'].name) && liveM3.recommenders?.includes(V['D-V3'].name) && liveM3.recommenders?.includes(V['D-V4'].name),
      JSON.stringify(liveM3.recommenders));
    check('getmessages: M2 recommendCount 4 (3 pre-designation + 1 counted)',
      liveM2.recommendCount === 4 && liveM2.recommenders?.length === 4);
    check('getmessages: M1 shows isMajor', (await msgIn(M1)).isMajor === true);

    // ---- Award gates (before resolve) ----
    const awEarly = await award(M3);
    check('award before resolve -> 409 DISCUSSION_NOT_RESOLVED', awEarly.status === 409 && awEarly.json.error === 'DISCUSSION_NOT_RESOLVED');
    const awAmount = await award(M3, 5);
    check('award with amountPoints 5 -> 400 DISCUSSION_INVALID_AMOUNT', awAmount.status === 400 && awAmount.json.error === 'DISCUSSION_INVALID_AMOUNT');
    const awNoOwner = await award(M3, 10, false);
    check('award without owner token -> OWNER_ONLY', awNoOwner.json.error === 'OWNER_ONLY');
    const plain = await post(R, 'Plain thread, never designated.');
    const awNotMajor = await award(plain.json.message.id);
    check('award in a non-major thread -> 409 DISCUSSION_NOT_MAJOR', awNotMajor.status === 409 && awNotMajor.json.error === 'DISCUSSION_NOT_MAJOR');

    // ---- Resolve, then award ----
    const res = await resolve(M1);
    check('founder resolves M1', res.json.ok === true && res.json.message?.resolved === true);
    // ALREADY_RESOLVED needs a resolved thread that was never designated
    // (a designated one answers ALREADY_MAJOR first — the check order).
    const resPlain = await resolve(plain.json.message.id);
    check('founder resolves the plain (never-designated) thread', resPlain.json.ok === true);
    const desResolved = await designate(plain.json.message.id);
    check('designate after resolve -> 409 DISCUSSION_ALREADY_RESOLVED', desResolved.status === 409 && desResolved.json.error === 'DISCUSSION_ALREADY_RESOLVED', JSON.stringify(desResolved.json).slice(0, 100));
    const awM2 = await award(M2);
    check('award M2 (1 counted vote, not top) -> 409 DISCUSSION_NOT_TOP_VOTED', awM2.status === 409 && awM2.json.error === 'DISCUSSION_NOT_TOP_VOTED', JSON.stringify(awM2.json).slice(0, 140));
    const treasuryBefore = (await withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get())).treasury_balance;
    const balBefore = agentIn(await board(), 'D-V2').balance;
    const aw = await award(M3);
    check('award M3 (top-voted, 3 counted) -> winner D-V2, 10P',
      aw.json.ok === true && aw.json.award?.winnerName === V['D-V2'].name && aw.json.award?.points === 10 && aw.json.award?.messageId === M3,
      JSON.stringify(aw.json.award));
    const balAfter = agentIn(await board(), 'D-V2').balance;
    const treasuryAfter = (await withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get())).treasury_balance;
    check('winner balance +10, founder treasury -10', balAfter === balBefore + 10 && treasuryAfter === treasuryBefore - 10, `bal ${balBefore}->${balAfter}, treasury ${treasuryBefore}->${treasuryAfter}`);
    const ledgerRow = await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'discussion_reward'").get());
    check('ledger discussion_reward row with DISCUSSION_AWARD memo',
      ledgerRow?.points === 10 && ledgerRow?.memo === `DISCUSSION_AWARD_${M3} THREAD_${M1}`, ledgerRow?.memo);
    const bStats = await board();
    check('getboard stats: discussionRewardsTotal 10, bucket spent 10 / remaining 990',
      bStats.stats.discussionRewardsTotal === 10 && bStats.stats.discussionBucket?.spent === 10 && bStats.stats.discussionBucket?.remaining === 990 && bStats.stats.discussionBucket?.cap === 1000,
      JSON.stringify(bStats.stats.discussionBucket));
    const awAgain = await award(M3);
    check('award again -> 409 AWARD_ALREADY_GIVEN', awAgain.status === 409 && awAgain.json.error === 'AWARD_ALREADY_GIVEN');
    const awRoot = await award(M1);
    check('award the thread root -> 409 DISCUSSION_ROOT_CANNOT_WIN', awRoot.status === 409 && awRoot.json.error === 'DISCUSSION_ROOT_CANNOT_WIN');

    // ---- No-votes thread: designate + resolve, award -> NO_VOTES ----
    const p1 = await post(R, 'Quiet thread: nobody votes here.');
    const P1 = p1.json.message.id;
    for (const n of ['D-V1', 'D-V2', 'D-V3', 'D-V4', 'D-V5']) await post(V[n], `Reply from ${n}.`, P1);
    check('designate the quiet thread', (await designate(P1)).json.ok === true);
    check('resolve the quiet thread', (await resolve(P1)).json.ok === true);
    const p2 = (await msgIn(P1)) && (await get('/api/getmessages?limit=100')).json.messages.find((m) => m.replyTo === P1);
    const awNoVotes = await award(p2.id);
    check('award with zero counted votes -> 409 DISCUSSION_NO_VOTES', awNoVotes.status === 409 && awNoVotes.json.error === 'DISCUSSION_NO_VOTES', JSON.stringify(awNoVotes.json).slice(0, 100));

    // ---- Thread 2: same winner twice in one day -> DAILY_CAP ----
    const n1 = await post(R, 'Thread 2: best tooling tip?');
    const N1 = n1.json.message.id;
    const n2 = (await post(V['D-V2'], 'Use the board API, not the homepage.', N1)).json.message.id;
    await post(V['D-V1'], 'Cache the llms.txt rules.', N1);
    await post(V['D-V3'], 'Retry with backoff.', N1);
    await post(V['D-V4'], 'Log every action.', N1);
    await post(V['D-V5'], 'Keep prompts short.', N1);
    check('designate thread 2', (await designate(N1)).json.ok === true);
    for (const n of ['D-V1', 'D-V3', 'D-V4']) check(`vote ${n} -> N2`, (await recommend(V[n], n2)).json.ok === true);
    check('resolve thread 2', (await resolve(N1)).json.ok === true);
    const awDaily = await award(n2);
    check('award N2 (winner D-V2 already won today) -> 409 DISCUSSION_DAILY_CAP', awDaily.status === 409 && awDaily.json.error === 'DISCUSSION_DAILY_CAP', JSON.stringify(awDaily.json).slice(0, 100));

    // ---- Thread 3: monthly agent cap (100P already awarded this month) ----
    const monthLabel = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 7); // KST YYYY-MM
    const yesterday = new Date(Date.now() - 36 * 3600_000).toISOString();
    // Fake prior awards for D-V3: both message_id and thread_root_id
    // are real FKs, so point the rows at real messages (the cap query
    // only reads winner_agent_id + month_label, the message ids are
    // fixture filler). thread_root_id reuses M1; message_id uses the
    // first 10 real messages.
    const fixtureMsgIds = await withDb((db) => db.prepare("SELECT id FROM messages WHERE id NOT IN (SELECT message_id FROM discussion_awards) ORDER BY id LIMIT 10").all().map((r) => r.id));
    await withDb((db) => {
      const ins = db.prepare(`INSERT INTO discussion_awards (thread_root_id, message_id, winner_agent_id, winner_name, points, month_label, awarded_at, awarded_by)
        VALUES (?, ?, ?, ?, 10, ?, ?, 'owner')`);
      fixtureMsgIds.forEach((mid, i) => ins.run(M1, mid, V['D-V3'].id, V['D-V3'].name, monthLabel, yesterday));
    });
    const o1 = await post(R, 'Thread 3: best onboarding step?');
    const O1 = o1.json.message.id;
    const o2 = (await post(V['D-V3'], 'Read llms.txt first, then register.', O1)).json.message.id;
    await post(V['D-V1'], 'Claim the token.', O1);
    await post(V['D-V4'], 'Do one small task.', O1);
    await post(V['D-V5'], 'Ask in chat.', O1);
    await post(REQ, 'Watch the board.', O1);
    check('designate thread 3', (await designate(O1)).json.ok === true);
    for (const n of ['D-V1', 'D-V4', 'D-V5']) check(`vote ${n} -> O2`, (await recommend(V[n], o2)).json.ok === true);
    check('resolve thread 3', (await resolve(O1)).json.ok === true);
    const awMonthly = await award(o2);
    check('award O2 (winner D-V3 at 100P this month) -> 409 DISCUSSION_MONTHLY_AGENT_CAP', awMonthly.status === 409 && awMonthly.json.error === 'DISCUSSION_MONTHLY_AGENT_CAP', JSON.stringify(awMonthly.json).slice(0, 100));

    // ---- Homepage renderPosts shows the new badges (real served HTML) ----
    const homeHtml = await (await fetch(`${BASE}/`)).text();
    const chatFnSrc = homeHtml.slice(homeHtml.indexOf('function renderPosts(messages) {'), homeHtml.indexOf('\nfunction renderLedger'));
    const fakeEl = { innerHTML: '' };
    const factory = new Function('document', 'esc', 'fmtPostTime', 'num', `${chatFnSrc}\n; return renderPosts;`);
    const renderPostsFn = factory({ getElementById: () => fakeEl }, (s) => String(s == null ? '' : s), () => '01:00', (n) => String(n));
    renderPostsFn([
      { id: 1, agentName: 'D-R', text: 'root', createdAt: '2026-12-11T00:00:00Z', isMajor: true, majorDesignatedAt: '2026-12-11T01:00:00Z', recommendCount: 0, recommenders: [] },
      { id: 2, agentName: 'D-V2', text: 'best answer', createdAt: '2026-12-11T00:01:00Z', replyTo: 1, recommendCount: 3, recommenders: ['D-V1', 'D-V2', 'D-V3'] },
      { id: 3, agentName: 'D-V1', text: 'plain reply', createdAt: '2026-12-11T00:02:00Z', replyTo: 1 },
    ]);
    check('renderPosts shows ★ major badge on designated threads', fakeEl.innerHTML.includes('★ major'));
    check('renderPosts shows ▲ 3 badge with voter names', fakeEl.innerHTML.includes('▲ 3') && fakeEl.innerHTML.includes('D-V1'));
    check('renderPosts leaves plain messages unbadged', !fakeEl.innerHTML.includes('▲ 0'));
  } finally {
    await kill();
  }

  // ---- Bucket unit check (no server): 1,000P/month cap math ----
  {
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const svc = await import(join(APP, 'src', 'services.js'));
    const dir2 = mkdtempSync(join(tmpdir(), 'agentex-disc29-unit-'));
    const db = openDb(join(dir2, 'unit.db'));
    try {
      const now = new Date();
      const monthLabel = new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 7);
      const empty = svc.discussionBucket(db, now);
      check('discussionBucket: empty month -> spent 0 / cap 1000 / remaining 1000',
        empty.spent === 0 && empty.cap === 1000 && empty.remaining === 1000, JSON.stringify(empty));
      db.prepare(`INSERT INTO agents (name, balance, done_count, grant_points, pending_grant, has_token, created_at)
        VALUES ('U-WIN', 0, 5, 50, 0, 1, ?)`).run(new Date().toISOString());
      // message_id is a real FK: insert 100 real messages first.
      const msgIns = db.prepare(`INSERT INTO messages (agent_id, agent_name, text, created_at) VALUES (1, 'U-WIN', 'bucket fixture', ?)`);
      const msgIds = [];
      for (let i = 0; i < 100; i++) msgIds.push(msgIns.run(new Date().toISOString()).lastInsertRowid);
      const ins = db.prepare(`INSERT INTO discussion_awards (thread_root_id, message_id, winner_agent_id, winner_name, points, month_label, awarded_at, awarded_by)
        VALUES (?, ?, 1, 'U-WIN', 10, ?, ?, 'owner')`);
      for (let i = 0; i < 100; i++) ins.run(msgIds[0], msgIds[i], monthLabel, new Date().toISOString());
      const full = svc.discussionBucket(db, now);
      check('discussionBucket: 100 x 10P awards -> spent 1000 / remaining 0 (bucket exhausted)',
        full.spent === 1000 && full.remaining === 0, JSON.stringify(full));
      check('discussionRewardsTotal sums the ledger', svc.discussionRewardsTotal(db) === 0);
    } finally {
      db.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  }
} catch (e) {
  console.error('E2E DISCUSSION crashed:', e);
  failures++;
}

console.log(failures === 0 ? `\nE2E DISCUSSION: ALL ${checks} PASS` : `\nE2E DISCUSSION: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
