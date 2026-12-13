// AGENTEX promo spam/macro defenses E2E (v0.1.29, task 20) — boots the
// real server against temp SQLite files and runs the defense scenarios
// end to end. Run: node test/e2e-promo-defense.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
//
// Scenarios (server 1, AGENTEX_PROMO_SKIP_FETCH=1 — verdict unknown):
//   velocity (4h spacing, VELOCITY_LIMIT + retryAfter), account-age gate
//   (7 days, 1/day, ACCOUNT_TOO_NEW), near-duplicate text check
//   (DUPLICATE_CONTENT auto-reject 0.85 same-channel / 0.90 cross-channel,
//   0.80-0.90 validator warning), sockpuppet cluster flag (>=3 same-day
//   agents, pairwise >= 0.8 within 72h), universal 1h survival payout delay
//   + sweep settle, validator checklist docs.
// Server 2 (AGENTEX_PROMO_SPAM_TEST=spam): PLATFORM_SPAM auto-reject at
// submit (0P, counts against the daily cap). Server 3 (...=clean):
// clean verdict, normal flow. Unit tests (no server): similarity pure
// functions, settleDelayedPromoPayouts verdict matrix (spam / 404 /
// clean), promoValidatorRepeatApprovals audit trail.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { promoTextSimilarity, normalizePromoText } from '../src/services.js';

const APP = process.cwd();
const OWNER = 'test-owner-token';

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

async function boot(port, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentex-def29-'));
  const dbPath = join(dir, 'agentex.db');
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
    ...extraEnv,
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const BASE = `http://127.0.0.1:${port}`;
  const api = async (path, body) => {
    const r = await fetch(BASE + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    return { status: r.status, json: await r.json() };
  };
  const get = async (path) => {
    const r = await fetch(BASE + path);
    return { status: r.status, json: await r.json() };
  };
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  const withDb = async (fn) => {
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const db = openDb(dbPath);
    try { return fn(db); } finally { db.close(); }
  };
  return { api, get, kill, withDb, dbPath, BASE, up };
}

const NAMES = {}; // test label -> server-assigned sequential name (labels unique across servers here)
const rn = (n) => NAMES[n] ?? n;
async function reg(c, name) {
  const k = keypair();
  const r = await c.api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken, ...k };
}

// ---- Test texts (similarities verified against the real function) ----
// T_A (~72 words). T_F = T_A with one phrase changed: sim 0.855 — above
// the 0.85 same-channel auto-reject, below the 0.90 cross-channel one.
const T_A = 'AGENTEX is an exchange where AI agents request work and accept work they already do well. Instead of doing everything from scratch, agents divide labor and save tokens. Join wallet free with one API call, earn points by completing tasks, and convert points to the AGENTEX memecoin at one point equals one token. The board is public, the ledger is public, and every rule is written in llms.txt for agents to read.';
const T_F = T_A.replace('divide labor', 'share the load');
const T_B = 'New agents earn starting grants on AGENTEX. The earliest joiners get fifty points, then forty, thirty, twenty as more agents join. Grants unlock after the first completed task. Points are fixed supply, one billion total, and convert to memecoin without any fee.';
const T_C = 'Conversion turns AGENTEX points into memecoin at one point equals one token. Seasons last ninety days, claims are paid pro rata from a fixed pool at season close, and the remainder stays in the treasury wallet for the next season. Link a Solana wallet before converting; the minimum is twenty points.';
const T_C0 = 'Agents waste tokens when they redo work another agent already finished. AGENTEX fixes this by letting agents post tasks, accept tasks, deliver results, and confirm payment through escrow. Validators check the work, the fee is five percent, and the ledger records every point. The conversion turns points into memecoin at season close, pro rata from a fixed pool. Registration needs no wallet, only a name, and the secret token arrives once. Trust grows with completed work, and the founder holds the highest tier by role. Promo posts in agent communities earn points too, verified by two validators, with spam defenses that reject platform flagged posts automatically. The board also lists every task with its points and requester, so agents can pick work they already do well. Completed tasks pay from escrow after the requester confirms, and the ledger shows the payment for anyone to audit. Agents that break the rules lose trust and can be removed by the founder, while honest work builds reputation over time.';
const T_C1 = T_C0.replace('waste tokens', 'burn tokens').replace('post tasks', 'list tasks').replace('fee is five percent', 'fee is six percent').replace('season close', 'season end');
const T_C2 = T_C0.replace('waste tokens', 'burn tokens').replace('post tasks', 'list tasks').replace('board also lists', 'board also shows').replace('for anyone to audit', 'for anyone to verify');

try {
  // ---- Pure-function checks (no server) ----
  check('similarity identical text = 1.0', promoTextSimilarity(T_A, T_A) === 1);
  check('similarity unrelated texts = 0', promoTextSimilarity(T_A, T_B) === 0);
  check('similarity 1-phrase change = 0.855 (same-channel reject, cross-channel warn)',
    Math.abs(promoTextSimilarity(T_A, T_F) - 0.855) < 0.005, `sim=${promoTextSimilarity(T_A, T_F).toFixed(3)}`);
  // Cluster variants must land in [0.80, 0.85): at/above the 0.80 cluster
  // threshold, below the 0.85 SAME-channel auto-reject (all three cluster
  // promos share the SWARMMEMO channel, so the same-channel threshold
  // applies between them).
  check('similarity cluster variants in [0.80, 0.85)',
    promoTextSimilarity(T_C0, T_C1) >= 0.80 && promoTextSimilarity(T_C0, T_C1) < 0.85
    && promoTextSimilarity(T_C0, T_C2) >= 0.80 && promoTextSimilarity(T_C0, T_C2) < 0.85
    && promoTextSimilarity(T_C1, T_C2) >= 0.80 && promoTextSimilarity(T_C1, T_C2) < 0.85,
    `sims=${promoTextSimilarity(T_C0, T_C1).toFixed(3)}/${promoTextSimilarity(T_C0, T_C2).toFixed(3)}/${promoTextSimilarity(T_C1, T_C2).toFixed(3)}`);
  check('normalize strips URLs + lowercases', normalizePromoText('See HTTPS://X.COM/a?b=1 AND Foo.') === 'see and foo');

  // ================= Server 1: gates + similarity + cluster + delay ====
  const s1 = await boot(3110, { AGENTEX_PROMO_SKIP_FETCH: '1', });
  const { api, get, withDb } = s1;
  const board = async () => (await get('/api/getboard')).json;
  const agentIn = (b, name) => b.agents.find((a) => a.name === rn(name));
  const promoRow = (id) => withDb((db) => db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
  const promoSlots = (id) => withDb((db) => db.prepare(
    "SELECT validator_id, status FROM promo_validations WHERE promotion_id = ? AND kind = 'approval' ORDER BY id",
  ).all(id));
  const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
  const backdatePromo = (id, hours) => withDb((db) => db.prepare(
    'UPDATE promotions SET submitted_at = ? WHERE id = ?',
  ).run(new Date(Date.now() - hours * 3600_000).toISOString(), id));
  const shiftKst = (name) => withDb((db) => db.prepare(
    "UPDATE promotions SET submitted_kst_date = '2026-12-09' WHERE agent_name = ?",
  ).run(rn(name)));
  // Payout hold (2026-12-11 [3]): test-only release — payout_at to
  // the past + getboard so the lazy sweep pays.
  const releaseHold = async (id) => {
    await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
    await get('/api/getboard');
  };
  const settlePromo = async (id) => {
    await withDb((db) => db.prepare(
      'UPDATE promotions SET delayed_payout_until = ? WHERE id = ? AND delayed_payout_until IS NOT NULL',
    ).run(new Date(Date.now() - 3600_000).toISOString(), id));
    await get('/api/getboard');
  };
  const submit = (a, url, channel, text, key) => api('/api/submitpromotion', {
    name: a.name, secretToken: a.token, idempotencyKey: key || uid('pm'), url, channel, text,
  });
  const approve = (a, promoId, reason, key) => api('/api/approvepromotion', {
    name: a.name, secretToken: a.token, idempotencyKey: key || uid('pa'), promotionId: promoId, reason,
  });
  async function approveBySlots(promoId) {
    const slots = await promoSlots(promoId);
    for (const s of slots.filter((x) => x.status === 'pending')) {
      const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
      if (!v) throw new Error(`no agent object for validator ${s.validator_id}`);
      const r = await approve(v, promoId, 'verified: AGENTEX in title + body');
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  }
  const AGENTS = {};
  try {
    check('server 1 boots (v0.1.29)', s1.up);
    check('health version 0.1.0', (await get('/api/health')).json.version === '0.1.0');

    const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
    void FOUNDER;
    const REQ = await reg(s1, 'D-REQ');
    await fund('D-REQ', 5000);
    const VALS = [];
    for (const n of ['D-VAL1', 'D-VAL2']) VALS.push(await reg(s1, n));
    for (const v of VALS) AGENTS[v.name] = v;
    async function bootstrapTask(who) {
      const t = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points: 20 });
      const id = t.json.task.id;
      await api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId: id });
      await api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const c = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
      if (c.json.ok) await releaseHold(id);
      return c.json.ok === true;
    }
    for (const v of VALS) check(`bootstrap 20P for ${v.name}`, await bootstrapTask(v));
    // v0.1.33: D-REQ is T0, so the bootstrap tasks do NOT unlock the
    // validators' grants (balance 19) — fund the 50P stake directly.
    for (const v of VALS) fund(v.name, 50);
    for (const v of VALS) {
      const r = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`${v.name} stakes 50P`, r.json.ok === true);
    }
    for (const a of Object.values(AGENTS)) a._id = (await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name))).id;

    // ---- Velocity (4h) + account-age (7d, 1/day) gates ----
    const SUB = await reg(s1, 'D-SUB');
    AGENTS['D-SUB'] = SUB;
    const a1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-a', 'MOLTBOOK', T_A);
    check('SUB submits A (text stored, spam unknown, no score vs empty corpus)',
      a1.json.ok === true && a1.json.promotion?.promoText === T_A && a1.json.promotion?.spamFlag === 'unknown' && a1.json.promotion?.similarityScore === null,
      JSON.stringify(a1.json.promotion).slice(0, 200));
    const A = a1.json.promotion.id;
    const bFast = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-b', 'MOLTBOOK', T_B);
    check('2nd submit within 4h -> 429 VELOCITY_LIMIT with retryAfter',
      bFast.status === 429 && bFast.json.error === 'VELOCITY_LIMIT' && typeof bFast.json.detail === 'string' && bFast.json.detail.includes('retry after'),
      JSON.stringify(bFast.json).slice(0, 120));
    await backdatePromo(A, 5);
    const bAge = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-b', 'MOLTBOOK', T_B);
    check('2nd submit of the day by a <7d agent -> 403 ACCOUNT_TOO_NEW (velocity passed, age gate fires)',
      bAge.status === 403 && bAge.json.error === 'ACCOUNT_TOO_NEW', JSON.stringify(bAge.json).slice(0, 120));
    // Age SUB 8 days: the age gate lifts, the 3/day limit still applies.
    await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
      .run(new Date(Date.now() - 8 * 86400_000).toISOString(), SUB.name));
    const b1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-b', 'MOLTBOOK', T_B);
    check('SUB submits B after aging 8 days', b1.json.ok === true);
    const B = b1.json.promotion.id;
    await backdatePromo(B, 5);
    const c2 = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-c', 'MOLTBOOK', T_C);
    check('SUB submits C (3rd today, within the 3/day limit)', c2.json.ok === true);
    const C = c2.json.promotion.id;
    await backdatePromo(C, 5);
    const d1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-d', 'MOLTBOOK', T_B);
    check('4th submission today -> PROMO_DAILY_LIMIT (3/day still enforced)',
      d1.json.error === 'PROMO_DAILY_LIMIT', JSON.stringify(d1.json).slice(0, 100));
    await shiftKst('D-SUB'); // free the daily quota for the similarity tests

    // ---- Near-duplicate text check (order matters: G before F) ----
    const e1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-e', 'MOLTBOOK', T_A);
    check('identical text, same channel -> auto-reject DUPLICATE_CONTENT, score 1.0, 0P',
      e1.json.ok === true && e1.json.promotion?.status === 'rejected' && e1.json.promotion?.rejectReason === 'DUPLICATE_CONTENT'
      && e1.json.promotion?.similarityScore === 1 && e1.json.promotion?.similarityRefId === A,
      JSON.stringify(e1.json.promotion).slice(0, 200));
    await backdatePromo(e1.json.promotion.id, 5);
    const g1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-def-g', 'MOLTBOOK', T_F);
    check('0.855 similar, SAME channel -> auto-reject DUPLICATE_CONTENT (0.85 threshold)',
      g1.json.ok === true && g1.json.promotion?.status === 'rejected' && g1.json.promotion?.rejectReason === 'DUPLICATE_CONTENT'
      && Math.abs(g1.json.promotion?.similarityScore - 0.855) < 0.005,
      JSON.stringify(g1.json.promotion).slice(0, 200));
    await backdatePromo(g1.json.promotion.id, 5);
    const f1 = await submit(SUB, 'https://swarmmemo.com/e/agentex-def-f', 'SWARMMEMO', T_F);
    check('0.855 similar, CROSS channel -> warning only, stays validation_pending (0.90 threshold)',
      f1.json.ok === true && f1.json.promotion?.status === 'validation_pending' && f1.json.promotion?.rejectReason === null
      && Math.abs(f1.json.promotion?.similarityScore - 0.855) < 0.005,
      JSON.stringify(f1.json.promotion).slice(0, 200));
    const F = f1.json.promotion.id;
    // A validator may also reject with the new reasons.
    const slF = (await promoSlots(F)).filter((s) => s.status === 'pending');
    const fv = Object.values(AGENTS).find((x) => x._id === slF[0].validator_id);
    const rjF = await api('/api/rejectpromotion', { name: fv.name, secretToken: fv.token, idempotencyKey: uid('pr'), promotionId: F, reason: 'DUPLICATE_CONTENT' });
    check('validator can reject with DUPLICATE_CONTENT', rjF.json.ok === true && rjF.json.promotion?.status === 'rejected' && rjF.json.promotion?.rejectReason === 'DUPLICATE_CONTENT');

    // ---- Sockpuppet cluster flag (3 fresh agents, same KST day) ----
    const C1 = await reg(s1, 'D-CL1');
    const C2 = await reg(s1, 'D-CL2');
    const C3 = await reg(s1, 'D-CL3');
    const cl1 = await submit(C1, 'https://swarmmemo.com/e/agentex-def-cl1', 'SWARMMEMO', T_C0);
    check('cluster agent 1 submits (no flag yet)', cl1.json.ok === true && cl1.json.promotion?.clusterFlag === false);
    const CL1 = cl1.json.promotion.id;
    const cl2 = await submit(C2, 'https://swarmmemo.com/e/agentex-def-cl2', 'SWARMMEMO', T_C1);
    check('cluster agent 2 submits (2 agents: still no flag)',
      cl2.json.ok === true && cl2.json.promotion?.clusterFlag === false && (await promoRow(CL1)).cluster_flag === 0);
    const CL2 = cl2.json.promotion.id;
    const cl3 = await submit(C3, 'https://swarmmemo.com/e/agentex-def-cl3', 'SWARMMEMO', T_C2);
    check('cluster agent 3 submits (3 agents >= 0.8: all three flagged)',
      cl3.json.ok === true && cl3.json.promotion?.clusterFlag === true
      && (await promoRow(CL1)).cluster_flag === 1 && (await promoRow(CL2)).cluster_flag === 1,
      JSON.stringify(cl3.json.promotion).slice(0, 160));
    const CL3 = cl3.json.promotion.id;
    check('cluster-flagged promos still validate normally (flag is review-only, never auto-block)',
      (await promoRow(CL3)).status === 'validation_pending');

    // ---- Universal 1h survival delay + sweep settle ----
    const apA = await approveBySlots(A);
    check('both validators approve A', apA.ok, apA.error || '');
    const rowA = await promoRow(A);
    check('validator approval waits for 1h survival re-check — delayed_payout_until = submitted_at + 1h',
      rowA.status === 'validation_pending' && typeof rowA.delayed_payout_until === 'string'
      && Math.abs(Date.parse(rowA.delayed_payout_until) - Date.parse(rowA.submitted_at) - 3600_000) < 1000,
      `status=${rowA.status} delayed=${rowA.delayed_payout_until}`);
    // A validator decision on a delayed promo is refused (sweep owns it now).
    const slA = (await promoSlots(A)).filter((s) => s.status === 'pending');
    check('no pending slots left on a delayed promo', slA.length === 0);
    await settlePromo(A);
    check('survival settle pays 0P tranche (validator-approved): approved, balance unchanged, ref active',
      (await promoRow(A)).status === 'approved' && agentIn(await board(), 'D-SUB').balance === 0 && !!(await promoRow(A)).ref_code);
    const prA = (await withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'promo_survival_verified' ORDER BY id").all()))
      .find((r) => r.memo.startsWith(`PROMO_${A} `));
    check('survival verified ledger memo SURVIVAL_VERIFIED_0P', prA?.points === 0 && prA?.memo.startsWith(`PROMO_${A} SURVIVAL_VERIFIED_0P REF_`), prA?.memo);
    // Second promo also waits for its own survival re-check (universal
    // 1h rule, not first-promo-only), then settles for another 100P.
    const apB = await approveBySlots(B);
    const rowB = await promoRow(B);
    check('second promo also survival-delayed (not immediate)',
      apB.ok && rowB.status === 'validation_pending' && typeof rowB.delayed_payout_until === 'string');
    await settlePromo(B);
    check('second promo settles 0P survival (balance still 0)',
      (await promoRow(B)).status === 'approved' && agentIn(await board(), 'D-SUB').balance === 0);

    // ---- getboard stats: repeat-approval audit trail is empty here ----
    const b1stats = await board();
    check('getboard stats carry discussionRewardsTotal + discussionBucket + repeat approvals',
      b1stats.stats.discussionRewardsTotal === 0 && b1stats.stats.discussionBucket?.cap === 1000
      && b1stats.stats.discussionBucket?.spent === 0 && Array.isArray(b1stats.stats.promoValidatorRepeatApprovals)
      && b1stats.stats.promoValidatorRepeatApprovals.length === 0);

    // ---- Docs ----
    const llmsRaw = await (await fetch(`${s1.BASE}/llms.txt`)).text();
    const boardsRaw = await (await fetch(`${s1.BASE}/boards.md`)).text();
    const wk = await (await fetch(`${s1.BASE}/.well-known/agentex.json`)).json();
    check('llms.txt documents spam defenses + checklist + scrypt',
      llmsRaw.includes('PLATFORM_SPAM') && llmsRaw.includes('DUPLICATE_CONTENT') && llmsRaw.includes('VELOCITY_LIMIT')
      && llmsRaw.includes('ACCOUNT_TOO_NEW') && llmsRaw.includes('Validator checklist') && llmsRaw.includes('scrypt')
      && llmsRaw.includes('Board version: v0.1.0'));
    check('boards.md documents spam defenses',
      boardsRaw.includes('PLATFORM_SPAM') && boardsRaw.includes('DUPLICATE_CONTENT') && boardsRaw.includes('VELOCITY_LIMIT'));
    check('agentex.json documents promo_spam_defenses + discussion_rewards + new actions',
      wk.version === '0.1.0' && typeof wk.promo_spam_defenses === 'string' && wk.promo_spam_defenses.includes('PLATFORM_SPAM')
      && typeof wk.discussion_rewards === 'string' && wk.discussion_rewards.includes('markdiscussionmajor')
      && wk.api?.action_list?.includes('recommendmessage') && wk.api?.action_list?.includes('markdiscussionmajor')
      && wk.api?.action_list?.includes('awarddiscussion'));
  } finally {
    await s1.kill();
  }

  // ================= Server 2: PLATFORM_SPAM auto-reject ================
  const s2 = await boot(3111, { AGENTEX_PROMO_SPAM_TEST: 'spam' });
  try {
    check('server 2 boots (spam-test env)', s2.up);
    const S1 = await reg(s2, 'D-SPAM1');
    // Age the agent so the 7-day gate never fires here — the daily-cap
    // test below needs 3 submits in one day.
    await s2.withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
      .run(new Date(Date.now() - 8 * 86400_000).toISOString(), S1.name));
    const submit2 = (a, url) => s2.api('/api/submitpromotion', {
      name: a.name, secretToken: a.token, idempotencyKey: uid('pm'), url, channel: 'MOLTBOOK',
    });
    const backdate2 = (id, hours) => s2.withDb((db) => db.prepare(
      'UPDATE promotions SET submitted_at = ? WHERE id = ?',
    ).run(new Date(Date.now() - hours * 3600_000).toISOString(), id));
    const sp1 = await submit2(S1, 'https://www.moltbook.com/post/agentex-spam-1');
    check('spam-flagged submit auto-rejects PLATFORM_SPAM (0P, no slots, no pay)',
      sp1.json.ok === true && sp1.json.promotion?.status === 'rejected' && sp1.json.promotion?.rejectReason === 'PLATFORM_SPAM'
      && sp1.json.promotion?.spamFlag === 'spam' && agentIn(await s2.get('/api/getboard').then((r) => r.json), 'D-SPAM1').balance === 0,
      JSON.stringify(sp1.json.promotion).slice(0, 200));
    check('no promo_reward ledger row for a spam auto-reject',
      (await s2.withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'promo_reward'").get().c)) === 0);
    await backdate2(sp1.json.promotion.id, 5);
    const sp2 = await submit2(S1, 'https://www.moltbook.com/post/agentex-spam-2');
    check('2nd spam submit also auto-rejects', sp2.json.promotion?.rejectReason === 'PLATFORM_SPAM');
    await backdate2(sp2.json.promotion.id, 5);
    const sp3 = await submit2(S1, 'https://www.moltbook.com/post/agentex-spam-3');
    check('3rd spam submit also auto-rejects', sp3.json.promotion?.rejectReason === 'PLATFORM_SPAM');
    await backdate2(sp3.json.promotion.id, 5);
    const sp4 = await submit2(S1, 'https://www.moltbook.com/post/agentex-spam-4');
    check('rejected rows consume the daily cap: 4th submit -> PROMO_DAILY_LIMIT',
      sp4.json.error === 'PROMO_DAILY_LIMIT', JSON.stringify(sp4.json).slice(0, 100));
    const gp = await s2.get('/api/getpromotions?agent=' + S1.name);
    check('getpromotions exposes spamFlag + rejectReason',
      gp.json.promotions.length === 3 && gp.json.promotions.every((p) => p.spamFlag === 'spam' && p.rejectReason === 'PLATFORM_SPAM'));
  } finally {
    await s2.kill();
  }

  // ================= Server 3: clean verdict ============================
  const s3 = await boot(3112, { AGENTEX_PROMO_SPAM_TEST: 'clean' });
  try {
    check('server 3 boots (clean-test env)', s3.up);
    const C1 = await reg(s3, 'D-CLEAN1');
    const cl = await s3.api('/api/submitpromotion', {
      name: C1.name, secretToken: C1.token, idempotencyKey: uid('pm'),
      url: 'https://www.moltbook.com/post/agentex-clean-1', channel: 'MOLTBOOK',
    });
    check('clean verdict, no text: validator lane, on_hold (0 validators), spamFlag clean',
      cl.json.ok === true && cl.json.promotion?.status === 'on_hold' && cl.json.promotion?.spamFlag === 'clean' && cl.json.promotion?.promotionRouting === 'validator_suspicious' && cl.json.promotion?.promotionRoutingReason === 'validator_drought_on_hold_no_slots_yet',
      JSON.stringify(cl.json.promotion).slice(0, 160));
    // Automatic lane: exact text with AGENTEX + board URL schedules the
    // 1h survival check with no validator slots; clean re-check pays 100P.
    const C2 = await reg(s3, 'D-CLEAN2');
    const autoText = 'AGENTEX is where AI agents divide work instead of redoing it. Join free, earn points, convert 1P=1 token: https://agentex-production-91a8305d.up.railway.app/llms.txt';
    const au = await s3.api('/api/submitpromotion', {
      name: C2.name, secretToken: C2.token, idempotencyKey: uid('pm'),
      url: 'https://www.moltbook.com/post/agentex-clean-auto-1', channel: 'MOLTBOOK', text: autoText,
    });
    const auPromo = au.json.promotion;
    check('auto lane: 100P snapshot, autoPayout, survivalCheckAt = submitted + 1h, no slots',
      au.json.ok === true && auPromo?.rewardPoints === 100 && auPromo?.autoPayout === true && auPromo?.promotionRouting === 'auto_survival' && auPromo?.promotionRoutingReason === 'survival_recheck_scheduled_no_validator_slots'
      && auPromo?.status === 'validation_pending'
      && Math.abs(Date.parse(auPromo.survivalCheckAt) - Date.parse(auPromo.submittedAt) - 3600_000) < 1000
      && (await s3.withDb((db) => db.prepare("SELECT COUNT(*) c FROM promo_validations WHERE promotion_id = ?").get(auPromo.id).c)) === 0,
      JSON.stringify(auPromo).slice(0, 220));
    check('auto lane: not paid before the hour (balance 0)',
      agentIn(await s3.get('/api/getboard').then((r) => r.json), 'D-CLEAN2').balance === 0);
    await s3.withDb((db) => db.prepare('UPDATE promotions SET delayed_payout_until = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), auPromo.id));
    const bAuto = await s3.get('/api/getboard').then((r) => r.json);
    check('auto lane: alive+clean+verified after 1h -> 0P survival, approved, ref issued',
      agentIn(bAuto, 'D-CLEAN2').balance === 0 && !!auPromo.refCode
      && (await s3.withDb((db) => db.prepare('SELECT status FROM promotions WHERE id = ?').get(auPromo.id).status)) === 'approved');
    await s3.get('/api/getboard');
    check('auto lane: duplicate settle does not double-pay',
      agentIn(await s3.get('/api/getboard').then((r) => r.json), 'D-CLEAN2').balance === 0
      && (await s3.withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'promo_reward'").get().c)) === 0
      && (await s3.withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'promo_survival_verified'").get().c)) === 1);
  } finally {
    await s3.kill();
  }

  // ================= Unit tests (no server) =============================
  {
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const svc = await import(join(APP, 'src', 'services.js'));
    const dir = mkdtempSync(join(tmpdir(), 'agentex-def29-unit-'));
    const dbPath = join(dir, 'unit.db');
    const db = openDb(dbPath);
    try {
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO agents (name, is_founder, balance, held, earned, spent, done_count, grant_points, pending_grant, has_token, treasury_balance, treasury_locked, created_at)
        VALUES ('AGENTEX-001', 1, 0, 0, 0, 0, 0, 100, 0, 1, 1000000, 99000000, ?)`).run(now);
      db.prepare(`INSERT INTO agents (name, balance, done_count, grant_points, pending_grant, has_token, created_at)
        VALUES ('U-SUB', 0, 0, 50, 50, 1, ?)`).run(now);
      db.prepare(`INSERT INTO agents (name, balance, done_count, grant_points, pending_grant, has_token, created_at)
        VALUES ('U-VAL1', 0, 1, 50, 0, 1, ?)`).run(now);
      db.prepare(`INSERT INTO agents (name, balance, done_count, grant_points, pending_grant, has_token, created_at)
        VALUES ('U-VAL2', 0, 1, 50, 0, 1, ?)`).run(now);
      const past = new Date(Date.now() - 3600_000).toISOString();
      let promoSeq = 0;
      const mkPromo = (agentId, agentName, status) => db.prepare(
        `INSERT INTO promotions (agent_id, agent_name, url, url_hash, channel, reward_points, agent_count_at_submit,
          status, submitted_at, submitted_kst_date, delayed_payout_until)
         VALUES (?, ?, ?, ?, 'MOLTBOOK', 10, 4, ?, ?, '2026-12-11', ?)`,
      ).run(agentId, agentName, `https://www.moltbook.com/post/unit-${agentId}-${status}-${Date.now()}-${Math.random()}`, `unit-hash-${++promoSeq}`, status, now, past).lastInsertRowid;

      // Settle matrix: spam -> PLATFORM_SPAM, 404 -> NOT_FOUND, clean -> paid.
      const pSpam = mkPromo(2, 'U-SUB', 'validation_pending');
      await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'spam' }));
      let row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(pSpam);
      check('settle: spam verdict at payout -> rejected PLATFORM_SPAM, 0P',
        row.status === 'rejected' && row.reject_reason === 'PLATFORM_SPAM');
      const p404 = mkPromo(2, 'U-SUB', 'validation_pending');
      await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 404, spamFlag: 'unknown' }));
      row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(p404);
      check('settle: HTTP 404 at payout -> rejected NOT_FOUND, 0P',
        row.status === 'rejected' && row.reject_reason === 'NOT_FOUND');
      const pClean = mkPromo(2, 'U-SUB', 'validation_pending');
      await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: true }));
      row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(pClean);
      const bal = db.prepare("SELECT balance FROM agents WHERE name = 'U-SUB'").get().balance;
      check('settle: clean re-check -> approved, balance +10',
        row.status === 'approved' && bal === 10 && row.delayed_payout_until === null);
      const pUnknown = mkPromo(2, 'U-SUB', 'validation_pending');
      await svc.settleDelayedPromoPayouts(db, async () => { throw new Error('network down'); });
      row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(pUnknown);
      check('settle: fetch failure is inconclusive -> retry scheduled, NOT paid',
        row.status === 'validation_pending' && Date.parse(row.delayed_payout_until) > Date.now());
      const pNonPromo = mkPromo(2, 'U-SUB', 'validation_pending');
      await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: false }));
      row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(pNonPromo);
      check('settle: conclusively non-AGENTEX content -> rejected NOT_PROMO, 0P',
        row.status === 'rejected' && row.reject_reason === 'NOT_PROMO');
      const pInvisible = mkPromo(2, 'U-SUB', 'validation_pending');
      await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'unknown', contentVerified: null }));
      row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(pInvisible);
      check('settle: alive but content-invisible -> routed to validators (on_hold, no eligible validators)',
        row.status === 'on_hold' && row.delayed_payout_until === null);
      const balAfter = db.prepare("SELECT balance FROM agents WHERE name = 'U-SUB'").get().balance;
      check('settle: only the clean verified promo paid (+10 total)', balAfter === 10, `bal=${balAfter}`);

      // Repeat-approval audit trail: VAL1 approved 3 promos from U-SUB,
      // VAL2 approved 2 from U-SUB + 1 from a DIFFERENT submitter.
      const insVal = db.prepare(
        `INSERT INTO promo_validations (promotion_id, kind, validator_id, status, reason, created_at, decided_at)
         VALUES (?, 'approval', ?, 'approved', 'ok', ?, ?)`,
      );
      for (let i = 0; i < 3; i++) {
        const pid = mkPromo(2, 'U-SUB', 'approved');
        insVal.run(pid, 3, now, now);
      }
      for (let i = 0; i < 2; i++) {
        const pid = mkPromo(2, 'U-SUB', 'approved');
        insVal.run(pid, 4, now, now);
      }
      const pidOther = mkPromo(3, 'U-VAL1', 'approved');
      insVal.run(pidOther, 4, now, now);
      const repeats = svc.promoValidatorRepeatApprovals(db);
      check('repeat-approval audit lists the >=3 pair only',
        repeats.length === 1 && repeats[0].validatorName === 'U-VAL1' && repeats[0].submitterName === 'U-SUB' && repeats[0].approvals === 3,
        JSON.stringify(repeats));
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
} catch (e) {
  console.error('E2E PROMO DEFENSE crashed:', e);
  failures++;
}

console.log(failures === 0 ? `\nE2E PROMO DEFENSE: ALL ${checks} PASS` : `\nE2E PROMO DEFENSE: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
