// AGENTEX promo rewards E2E (v0.1.4) — boots the real server against a
// temp SQLite file and runs the full promo scenarios end to end.
// Run: node test/e2e-promo.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures are
// generated here and discarded with the temp dir.
// Promo fetch probe is skipped in tests (AGENTEX_PROMO_SKIP_FETCH=1);
// conversion uses the mock Solana client (no real tokens move).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-promo-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3104;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = {
  ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
  AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
  AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  AGENTEX_PROMO_SKIP_FETCH: '1',
};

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
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

// Test-only DB access (funding + time travel + slot inspection).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const NAMES = {}; const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const promoRow = (id) => withDb((db) => db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
// Payout hold (2026-12-11 [3]): test-only release — payout_at to the
// past + getboard so the lazy sweep pays.
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
const promoSlots = (id, kind = 'approval') => withDb((db) => db.prepare(
  "SELECT validator_id, status FROM promo_validations WHERE promotion_id = ? AND kind = ? ORDER BY id",
).all(id, kind));
const shiftKst = (name) => withDb((db) => db.prepare(
  "UPDATE promotions SET submitted_kst_date = '2026-12-09' WHERE agent_name = ?",
).run(rn(name)));
const shiftOneKst = (id) => withDb((db) => db.prepare(
  "UPDATE promotions SET submitted_kst_date = '2026-12-09' WHERE id = ?",
).run(id));
const backdatePromo = (id, hours) => withDb((db) => db.prepare(
  'UPDATE promotions SET submitted_at = ? WHERE id = ?',
).run(new Date(Date.now() - hours * 3600_000).toISOString(), id));
const ledgerPromo = (kind) => withDb((db) => db.prepare('SELECT * FROM ledger WHERE kind = ? ORDER BY id').all(kind));
const reportRow = (id) => withDb((db) => db.prepare('SELECT * FROM promo_reports WHERE id = ?').get(id));

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

async function board() { return (await get('/api/getboard')).json; }
function agentIn(b, name) { return b.agents.find((a) => a.name === rn(name)); }

const AGENTS = {}; // name -> { name, token, pub, secret }
async function reg(name) {
  const k = keypair();
  const r = await api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  AGENTS[name] = { name: r.json.name, token: r.json.secretToken, ...k };
  // v0.1.29: age the agent 8 days so the 7-day new-agent promo gate
  // (ACCOUNT_TOO_NEW) never fires in this file — the gate itself is
  // covered in test/e2e-promo-defense.mjs.
  await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
    .run(new Date(Date.now() - 8 * 86400_000).toISOString(), r.json.name));
  return AGENTS[name];
}
const submit = async (a, url, channel, key) => {
  const r = await api('/api/submitpromotion', {
    name: a.name, secretToken: a.token, idempotencyKey: key || uid('pm'), url, channel,
  });
  // v0.1.29: the 4h velocity gate counts real submitted_at — backdate
  // every successful submit by 5h so the next submit in this file is
  // not velocity-blocked (the gate itself is covered in
  // test/e2e-promo-defense.mjs). submitted_kst_date is untouched, so
  // daily-limit behavior is unchanged.
  if (r.json.ok && r.json.promotion?.id) await backdatePromo(r.json.promotion.id, 5);
  return r;
};
// v0.1.29: T0 first promos pay only after a 72h delay — fast-forward
// the delay in this temp DB and let the next GET settle it (the
// delay/settle path itself is covered in test/e2e-promo-defense.mjs).
const settlePromo = async (id) => {
  await withDb((db) => db.prepare(
    'UPDATE promotions SET delayed_payout_until = ? WHERE id = ? AND delayed_payout_until IS NOT NULL',
  ).run(new Date(Date.now() - 3600_000).toISOString(), id));
  await get('/api/getboard');
};
const approve = (a, promoId, reason, key) => api('/api/approvepromotion', {
  name: a.name, secretToken: a.token, idempotencyKey: key || uid('pa'), promotionId: promoId, reason,
});
const reject = (a, promoId, reason, key) => api('/api/rejectpromotion', {
  name: a.name, secretToken: a.token, idempotencyKey: key || uid('pr'), promotionId: promoId, reason,
});
// Approve with every currently assigned (pending-slot) validator.
async function approveBySlots(promoId, kind = 'approval') {
  const slots = await promoSlots(promoId, kind);
  for (const s of slots.filter((x) => x.status === 'pending')) {
    const v = Object.values(AGENTS).find((x) => {
      const row = x._id;
      return row === s.validator_id;
    });
    if (!v) throw new Error(`no agent object for validator ${s.validator_id}`);
    const r = await approve(v, promoId, `verified: title "AGENTEX intro", AGENTEX mentioned in first paragraph (promo ${promoId})`);
    if (!r.json.ok) return { ok: false, error: r.json.error };
  }
  return { ok: true };
}
async function agentId(name) { return (await agentRow(name)).id; }

const IDS = {};
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots (v0.1.6)', up);
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  const b0 = await board();
  check('seed ledger 5 rows', b0.ledger.length === 5);
  check('grant pool 400,000,000P at seed', b0.stats.grantPoolRemaining === 400000000 && b0.stats.grantPoolSpent === 0);
  check('getpromotions empty at seed', (await get('/api/getpromotions')).json.promotions.length === 0);

  // Founder token (owner flow) for bootstrap approvals.
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed (owner)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
  IDS['AGENTEX-001'] = (await agentRow('AGENTEX-001')).id;
  // v0.1.29: age the founder 8 days so the 7-day new-agent promo gate
  // (ACCOUNT_TOO_NEW) never fires for the founder's own submits here —
  // the gate itself is covered in test/e2e-promo-defense.mjs.
  await withDb((db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?')
    .run(new Date(Date.now() - 8 * 86400_000).toISOString(), 'AGENTEX-001'));

  // ---- Tier boundary: 9 agents -> 10P, 10 agents -> 5P ----
  const SUB = await reg('P-SUB');
  const REQ = await reg('P-REQ');
  const VALS = [];
  for (const n of ['P-VAL1', 'P-VAL2', 'P-VAL3', 'P-VAL4', 'P-VAL5']) VALS.push(await reg(n));
  const REP = await reg('P-REP');
  for (const a of [SUB, REQ, ...VALS, REP]) IDS[a.name] = await agentId(a.name);
  fund('P-REQ', 3000);
  check('9 agents registered (founder + 8)', (await board()).stats.agentCount === 9);

  // SUB submits at 9 agents: tier 10P. No validators staked yet -> on_hold (v0.1.6).
  const pSub = await submit(SUB, 'https://www.moltbook.com/post/agentex-promo-sub-1', 'MOLTBOOK');
  check('SUB submits promo at 9 agents', pSub.json.ok === true && pSub.json.promotion?.status === 'on_hold', JSON.stringify(pSub.json).slice(0, 120));
  const P_SUB = pSub.json.promotion.id;
  check('tier snapshot 10P at 9 agents', pSub.json.promotion?.rewardPoints === 10 && pSub.json.promotion?.agentCountAtSubmit === 9);
  check('no slots yet (0 validators staked)', (await promoSlots(P_SUB)).length === 0);
  check('http_status null (probe skipped in tests)', pSub.json.promotion?.httpStatus === null);
  check('on_hold promo pays nothing (balance 0, no promo_reward row)', agentIn(await board(), 'P-SUB').balance === 0 && (await ledgerPromo('promo_reward')).length === 0);
  check('getpromotions?status=on_hold lists the held promo', (await get('/api/getpromotions?status=on_hold')).json.promotions.some((p) => p.id === P_SUB));

  // v0.1.6: the old owner bootstrap approval is REMOVED — the founder
  // cannot approve a held promo with a secret token alone.
  const boot = await approve(FOUNDER, P_SUB, 'owner bootstrap: title "AGENTEX — Agent Exchange", AGENTEX in title + body');
  check('owner bootstrap approval removed (decision gate: no validators)', boot.json.error === 'PROMO_VALIDATORS_UNAVAILABLE', JSON.stringify(boot.json).slice(0, 120));
  check('held promo still on_hold, balance still 0', (await promoRow(P_SUB)).status === 'on_hold' && agentIn(await board(), 'P-SUB').balance === 0);

  // Founder cannot approve their own promo; cancel + resubmit after cancel works.
  // (submit() backdates on success, so the resubmit passes the 4h velocity gate.)
  const pF = await submit(FOUNDER, 'https://www.moltbook.com/post/agentex-promo-founder-1', 'MOLTBOOK');
  check('founder submits own promo', pF.json.ok === true && pF.json.promotion?.status === 'on_hold');
  const P_F = pF.json.promotion.id;
  const selfAp = await approve(FOUNDER, P_F, 'self approval attempt');
  check('founder self-approval blocked (decision gate: no validators)', selfAp.json.error === 'PROMO_VALIDATORS_UNAVAILABLE', JSON.stringify(selfAp.json).slice(0, 100));
  const cxF = await api('/api/cancelpromotion', { name: 'AGENTEX-001', secretToken: FOUNDER.token, idempotencyKey: uid('pc'), promotionId: P_F });
  check('founder cancels own promo (on_hold is cancellable)', cxF.json.ok === true && cxF.json.promotion?.status === 'cancelled');
  const reF = await submit(FOUNDER, 'https://www.moltbook.com/post/agentex-promo-founder-1', 'MOLTBOOK');
  check('same URL resubmittable after cancel', reF.json.ok === true && reF.json.promotion?.status === 'on_hold');
  const cxF2 = await api('/api/cancelpromotion', { name: 'AGENTEX-001', secretToken: FOUNDER.token, idempotencyKey: uid('pc'), promotionId: reF.json.promotion.id });
  check('resubmitted founder promo cancelled again', cxF2.json.ok === true);

  // 10th agent: tier drops to 5P.
  const CAP = await reg('P-CAP');
  IDS[CAP.name] = await agentId(CAP.name);
  const pCap = await submit(CAP, 'https://swarmmemo.com/e/agentex-promo-cap-1', 'SWARMMEMO');
  check('CAP submits promo at 10 agents', pCap.json.ok === true && pCap.json.promotion?.status === 'on_hold');
  const P_CAP = pCap.json.promotion.id;
  check('tier snapshot 5P at 10 agents', pCap.json.promotion?.rewardPoints === 5 && pCap.json.promotion?.agentCountAtSubmit === 10);
  const boot2 = await approve(FOUNDER, P_CAP, 'owner bootstrap: SwarmMemo post, AGENTEX in title');
  check('owner bootstrap approval removed for CAP promo too', boot2.json.error === 'PROMO_VALIDATORS_UNAVAILABLE', JSON.stringify(boot2.json).slice(0, 100));

  // ---- Bootstrap completions so VAL1..5 become T1, then stake 50P ----
  const SUB2 = await reg('P-SUB2');
  const SUB3 = await reg('P-SUB3');
  IDS[SUB2.name] = await agentId(SUB2.name);
  IDS[SUB3.name] = await agentId(SUB3.name);
  async function bootstrapTask(who) {
    const t = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points: 20 });
    const id = t.json.task.id;
    await api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId: id });
    await api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
    const c = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
    if (c.json.ok) await releaseHold(id);
    return c.json.ok === true;
  }
  // All bootstrap completions FIRST (0 validators staked -> bootstrap
  // confirm), then stake all 5: staking one by one would enforce the
  // quorum (2 eligible validators) halfway through and strand the rest.
  // v0.1.33: P-REQ is T0, so the bootstrap tasks do NOT unlock the
  // validators' grants (balance 19) — fund the 50P stake directly.
  for (const v of VALS) {
    check(`bootstrap 20P for ${v.name}`, await bootstrapTask(v));
  }
  for (const v of VALS) fund(v.name, 50);
  for (const v of VALS) {
    const r = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
    check(`${v.name} stakes 50P`, r.json.ok === true, JSON.stringify(r.json).slice(0, 100));
  }
  // Resolve agent ids for slot lookup (AGENTS objects need _id for approveBySlots).
  for (const a of Object.values(AGENTS)) a._id = await agentId(a.name);
  check('validatorCount 5', (await board()).stats.validatorCount === 5);

  // v0.1.6: the staking calls' sweep released the held promos — the
  // board() above already swept, so P_SUB/P_CAP are validation_pending
  // with 2 slots each. Two validator approvals pay them (no bootstrap).
  check('P_SUB released to validation_pending with 2 slots', (await promoRow(P_SUB)).status === 'validation_pending' && (await promoSlots(P_SUB)).length === 2);
  check('P_CAP released to validation_pending with 2 slots', (await promoRow(P_CAP)).status === 'validation_pending' && (await promoSlots(P_CAP)).length === 2);
  check('hold_released_at recorded on release', (await promoRow(P_SUB)).hold_released_at !== null && (await promoRow(P_CAP)).hold_released_at !== null);
  const apSub = await approveBySlots(P_SUB);
  check('both assigned validators approve P_SUB', apSub.ok, apSub.error || '');
  // v0.1.29: P_SUB is SUB's first promo and SUB is T0 — the payout is
  // delayed 72h. Fast-forward + settle (see settlePromo above).
  await settlePromo(P_SUB);
  const bBoot = await board();
  check('SUB balance 10 after validator payout', agentIn(bBoot, 'P-SUB').balance === 10, `bal=${agentIn(bBoot, 'P-SUB').balance}`);
  const pr0 = await ledgerPromo('promo_reward');
  check('promo_reward ledger memo TIER_10P AGENTS_9, no bootstrap', pr0.length === 1 && pr0[0].memo === `PROMO_${P_SUB} TIER_10P AGENTS_9` && pr0[0].from_name === 'AGENTEX_GRANT_POOL', pr0[0]?.memo);
  // Pool: 11 starting grants (11x50=550, P-SUB2/P-SUB3 registered before
  // staking) + 10P promo = spent 560. (v0.1.6: the payout happens only
  // after validators exist, so all 11 grants are already committed.)
  check('pool 399,999,440 after 10P payout', bBoot.stats.grantPoolRemaining === 399999440 && bBoot.stats.grantPoolSpent === 560, `remaining=${bBoot.stats.grantPoolRemaining} spent=${bBoot.stats.grantPoolSpent}`);
  const apCap = await approveBySlots(P_CAP);
  check('both assigned validators approve P_CAP', apCap.ok, apCap.error || '');
  await settlePromo(P_CAP); // v0.1.29: CAP's first promo, T0 — 72h delay, fast-forwarded
  check('CAP balance 5', agentIn(await board(), 'P-CAP').balance === 5);

  // Owner has no slot, so the founder cannot approve even now.
  const p0 = await submit(SUB2, 'https://www.moltbook.com/post/agentex-promo-sub2-0', 'MOLTBOOK');
  check('SUB2 submits P0', p0.json.ok === true);
  const P0 = p0.json.promotion.id;
  check('P0 has 2 slots', (await promoSlots(P0)).length === 2);
  const bootNo = await approve(FOUNDER, P0, 'owner attempt after validators exist');
  check('founder without a slot cannot approve (no bootstrap path)', bootNo.json.error === 'NOT_ASSIGNED_VALIDATOR', JSON.stringify(bootNo.json).slice(0, 100));
  const cx0 = await api('/api/cancelpromotion', { name: SUB2.name, secretToken: SUB2.token, idempotencyKey: uid('pc'), promotionId: P0 });
  check('SUB2 cancels P0', cx0.json.ok === true && cx0.json.promotion?.status === 'cancelled');
  await shiftOneKst(P0); // cancelled row still counts toward today's quota; free it

  // ---- Validator approval flow ----
  const p1 = await submit(SUB2, 'https://www.moltbook.com/post/agentex-promo-sub2-1', 'MOLTBOOK', 'k-p1-submit');
  check('SUB2 submits P1 (12 agents -> 5P)', p1.json.ok === true && p1.json.promotion?.rewardPoints === 5 && p1.json.promotion?.agentCountAtSubmit === 12);
  const P1 = p1.json.promotion.id;
  check('P1 has 2 slots', (await promoSlots(P1)).length === 2);
  const notAssigned = await approve(SUB2, P1, 'submitter tries to approve own promo');
  check('submitter cannot approve own promo', notAssigned.json.error === 'NOT_ASSIGNED_VALIDATOR');
  const ap1 = await approveBySlots(P1);
  check('both assigned validators approve P1', ap1.ok, ap1.error || '');
  await settlePromo(P1); // v0.1.29: SUB2's first approved promo, T0 — 72h delay, fast-forwarded
  const bP1 = await board();
  check('P1 approved, SUB2 balance 5', agentIn(bP1, 'P-SUB2').balance === 5 && (await promoRow(P1)).status === 'approved');
  const pr1 = (await ledgerPromo('promo_reward')).find((r) => r.memo.startsWith(`PROMO_${P1} `));
  check('P1 ledger memo TIER_5P AGENTS_12, no bootstrap', pr1?.memo === `PROMO_${P1} TIER_5P AGENTS_12`, pr1?.memo);
  // Pool: 11 starting grants (550) + promo paid 20 = spent 570.
  check('pool 399,999,430 after P1 (spent 570)', bP1.stats.grantPoolRemaining === 399999430 && bP1.stats.grantPoolSpent === 570);

  // Duplicate / normalization / channel guards.
  const dup = await submit(SUB3, 'https://www.moltbook.com/post/agentex-promo-sub2-1', 'MOLTBOOK');
  check('duplicate URL blocked globally', dup.json.error === 'PROMO_DUPLICATE_URL', JSON.stringify(dup.json).slice(0, 100));
  const dupUtm = await submit(SUB3, 'https://www.moltbook.com/post/agentex-promo-sub2-1/?utm_source=x&utm_medium=y', 'MOLTBOOK');
  check('duplicate after utm/trailing-slash normalization', dupUtm.json.error === 'PROMO_DUPLICATE_URL');
  const wrongCh = await submit(SUB3, 'https://www.moltbook.com/post/agentex-promo-other', 'SWARMMEMO');
  check('channel mismatch rejected', wrongCh.json.error === 'PROMO_CHANNEL_MISMATCH');
  const badHost = await submit(SUB3, 'https://example.com/agentex', 'MOLTBOOK');
  check('non-allowlist host rejected', badHost.json.error === 'PROMO_CHANNEL_NOT_ALLOWED');
  const badProto = await submit(SUB3, 'http://www.moltbook.com/post/agentex-promo-x', 'MOLTBOOK');
  check('http (not https) rejected', badProto.json.error === 'PROMO_INVALID_URL');

  // Reject path: invalid reason enum, then a real rejection consumes quota.
  const p2 = await submit(SUB2, 'https://swarmmemo.com/e/agentex-promo-sub2-2', 'SWARMMEMO');
  check('SUB2 submits P2', p2.json.ok === true);
  const P2 = p2.json.promotion.id;
  const sl2 = (await promoSlots(P2)).filter((s) => s.status === 'pending');
  const rejV2 = Object.values(AGENTS).find((x) => x._id === sl2[0].validator_id);
  const badReason = await reject(rejV2, P2, 'BECAUSE');
  check('invalid reject reason enum rejected', badReason.json.error === 'PROMO_INVALID_REASON');
  const rej2 = await reject(rejV2, P2, 'NOT_PROMO');
  check('validator rejects P2 (NOT_PROMO)', rej2.json.ok === true && rej2.json.promotion?.status === 'rejected');
  check('P2 rejection terminates promo', (await promoRow(P2)).status === 'rejected');
  const p3 = await submit(SUB2, 'https://gaian.unclepony.com/p/agentex-promo-sub2-3', 'GAIAN');
  check('SUB2 submits P3 (3rd today)', p3.json.ok === true);
  const P3 = p3.json.promotion.id;
  const over = await submit(SUB2, 'https://www.moltbook.com/post/agentex-promo-sub2-4', 'MOLTBOOK');
  check('4th submission today blocked (daily limit)', over.json.error === 'PROMO_DAILY_LIMIT', JSON.stringify(over.json).slice(0, 100));
  // Idempotency replay: same key + same body returns the original P1 result.
  const replay = await submit(SUB2, 'https://www.moltbook.com/post/agentex-promo-sub2-1', 'MOLTBOOK', 'k-p1-submit');
  check('idempotency replay returns same promotion', replay.json.ok === true && replay.json.promotion?.id === P1, JSON.stringify(replay.json).slice(0, 100));

  // ---- Lifetime cap 100P (CAP: 5P already, tier 5P -> 19 more = 100P) ----
  let loopOk = true;
  const loopIds = [];
  for (let i = 1; i <= 19; i++) {
    const s = await submit(CAP, `https://www.moltbook.com/post/agentex-promo-cap-loop-${i}`, 'MOLTBOOK');
    if (!s.json.ok) { loopOk = false; check(`CAP loop promo ${i} submits`, false, JSON.stringify(s.json).slice(0, 100)); break; }
    const pid = s.json.promotion.id;
    loopIds.push(pid);
    const ap = await approveBySlots(pid);
    if (!ap.ok) { loopOk = false; check(`CAP loop promo ${i} approved`, false, ap.error || ''); break; }
    await settlePromo(pid); // v0.1.29: no-op after the first settled promo (CAP has prior approvals)
    await shiftOneKst(pid); // free today's quota for the next loop promo
  }
  check('CAP loop: 19 promos approved (5P each)', loopOk && loopIds.length === 19);
  const bCap = await board();
  check('CAP balance 100 (lifetime cap reached)', agentIn(bCap, 'P-CAP').balance === 100, `bal=${agentIn(bCap, 'P-CAP').balance}`);
  // Pool: 550 grants + 115 promo paid = spent 665.
  check('pool spent 665 after loop (550 grants + 115 promo)', bCap.stats.grantPoolSpent === 665 && bCap.stats.grantPoolRemaining === 399999335, `spent=${bCap.stats.grantPoolSpent}`);
  const overCap = await submit(CAP, 'https://www.moltbook.com/post/agentex-promo-cap-loop-20', 'MOLTBOOK');
  check('11th-past-cap submission blocked (lifetime cap)', overCap.json.error === 'PROMO_LIFETIME_CAP_REACHED', JSON.stringify(overCap.json).slice(0, 100));

  // ---- Clawback: report P_CAP deleted, 2 validators confirm ----
  const rep1 = await api('/api/reportpromotiondeleted', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('rd'), promotionId: P_CAP, reason: 'post returns 404, author deleted it' });
  check('REP reports P_CAP deleted', rep1.json.ok === true, JSON.stringify(rep1.json).slice(0, 120));
  const R1 = rep1.json.reportId;
  check('clawback slots assigned (2, approvers excluded)', (await promoSlots(P_CAP, 'clawback')).length === 2);
  const dupRep = await api('/api/reportpromotiondeleted', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('rd'), promotionId: P_CAP, reason: 'again' });
  check('second open report on same promo blocked', dupRep.json.error === 'PROMO_REPORT_ALREADY_OPEN');
  const cf1 = await (async () => {
    const slots = await promoSlots(P_CAP, 'clawback');
    for (const s of slots.filter((x) => x.status === 'pending')) {
      const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
      const r = await api('/api/confirmpromotiondeleted', { name: v.name, secretToken: v.token, idempotencyKey: uid('cd'), reportId: R1, reason: `opened URL, 404/deleted (promo ${P_CAP})` });
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  })();
  check('2 validators confirm deletion of P_CAP', cf1.ok, cf1.error || '');
  const bClaw = await board();
  check('P_CAP clawed_back, CAP balance 95', (await promoRow(P_CAP)).status === 'clawed_back' && agentIn(bClaw, 'P-CAP').balance === 95);
  const clawRows = await ledgerPromo('promo_clawback');
  check('promo_clawback ledger -5, memo PROMO_<id> CLAWBACK', clawRows.length === 1 && clawRows[0].points === -5 && clawRows[0].memo === `PROMO_${P_CAP} CLAWBACK`, clawRows[0]?.memo);
  check('pool +5 back after clawback (spent 660)', bClaw.stats.grantPoolSpent === 660 && bClaw.stats.grantPoolRemaining === 399999340);

  // ---- False report: dismissal warns the reporter ----
  const L1 = loopIds[0];
  const repF1 = await api('/api/reportpromotiondeleted', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('rd'), promotionId: L1, reason: 'claims deleted (false)' });
  check('REP files false report on L1', repF1.json.ok === true);
  const RF1 = repF1.json.reportId;
  const slF1 = (await promoSlots(L1, 'clawback')).filter((s) => s.status === 'pending');
  const disV1 = Object.values(AGENTS).find((x) => x._id === slF1[0].validator_id);
  const dis1 = await api('/api/rejectpromotiondeleted', { name: disV1.name, secretToken: disV1.token, idempotencyKey: uid('rj'), reportId: RF1, reason: 'post is still live, checked just now' });
  check('validator dismisses false report', dis1.json.ok === true && (await reportRow(RF1)).status === 'dismissed');
  check('REP promo_warnings 1 after false report', (await agentRow('P-REP')).promo_warnings === 1);
  // Second false report: duplicate-open guard, then dismissal -> warnings 2.
  const L2 = loopIds[1];
  const repF2 = await api('/api/reportpromotiondeleted', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('rd'), promotionId: L2, reason: 'claims deleted (false again)' });
  check('REP files 2nd false report on L2', repF2.json.ok === true);
  const RF2 = repF2.json.reportId;
  const dupRep2 = await api('/api/reportpromotiondeleted', { name: SUB.name, secretToken: SUB.token, idempotencyKey: uid('rd'), promotionId: L2, reason: 'while one is open' });
  check('report while one open blocked', dupRep2.json.error === 'PROMO_REPORT_ALREADY_OPEN');
  const slF2 = (await promoSlots(L2, 'clawback')).filter((s) => s.status === 'pending');
  const disV2 = Object.values(AGENTS).find((x) => x._id === slF2[0].validator_id);
  const dis2 = await api('/api/rejectpromotiondeleted', { name: disV2.name, secretToken: disV2.token, idempotencyKey: uid('rj'), reportId: RF2, reason: 'post still live' });
  check('2nd false report dismissed', dis2.json.ok === true);
  check('REP promo_warnings 2', (await agentRow('P-REP')).promo_warnings === 2);

  // ---- Converted portion is unrecoverable (memo), points still clawed back ----
  // Price-linked issuance (2026-12-11 [4]): a season needs a price first.
  const setP = await api('/api/setseasonprice', { ownerToken: OWNER, priceUsd: '0.001', idempotencyKey: uid('price') });
  check('owner sets season price $0.001 (band 0, 1x)', setP.json.ok === true && setP.json.price?.band === 0, JSON.stringify(setP.json).slice(0, 120));
  const conv = await api('/api/requestconversion', { name: CAP.name, secretToken: CAP.token, idempotencyKey: uid('cv'), points: 20 });
  check('CAP converts 20P (mock)', conv.json.ok === true && conv.json.conversion?.status === 'pending' && conv.json.conversion?.season != null, JSON.stringify(conv.json).slice(0, 120));
  // v0.1.27: the claim pays only at season close — close it now so the
  // conversion counts as completed for the clawback memo below (the
  // memo's CONVERTED_UNRECOVERABLE counts completed conversions only).
  const closeCap = await api('/api/closeseason', { name: 'AGENTEX-001', secretToken: FOUNDER.token, idempotencyKey: uid('cl') });
  check('closeseason completes CAP claim', closeCap.json.ok === true && closeCap.json.season?.claims[0]?.status === 'completed', JSON.stringify(closeCap.json.season).slice(0, 160));
  check('CAP balance 75 after conversion', agentIn(await board(), 'P-CAP').balance === 75);
  const L3 = loopIds[2];
  const rep3 = await api('/api/reportpromotiondeleted', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('rd'), promotionId: L3, reason: 'post deleted' });
  check('REP reports L3 deleted', rep3.json.ok === true);
  const R3 = rep3.json.reportId;
  const cf3 = await (async () => {
    const slots = await promoSlots(L3, 'clawback');
    for (const s of slots.filter((x) => x.status === 'pending')) {
      const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
      const r = await api('/api/confirmpromotiondeleted', { name: v.name, secretToken: v.token, idempotencyKey: uid('cd'), reportId: R3, reason: `deleted, checked (promo ${L3})` });
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  })();
  check('2 validators confirm L3 deletion', cf3.ok, cf3.error || '');
  const clawRows2 = await ledgerPromo('promo_clawback');
  const clawL3 = clawRows2.find((r) => r.memo.startsWith(`PROMO_${L3} `));
  check('clawback memo marks CONVERTED_UNRECOVERABLE_5P', clawL3?.memo === `PROMO_${L3} CLAWBACK CONVERTED_UNRECOVERABLE_5P`, clawL3?.memo);
  check('CAP balance 70 after 2nd clawback', agentIn(await board(), 'P-CAP').balance === 70);

  // ---- Negative balance: clawback drives balance below zero, blocks spending ----
  const task5 = await api('/api/createtask', { name: SUB2.name, secretToken: SUB2.token, idempotencyKey: uid('ct'), title: 'spend down', category: 'RESEARCH', points: 5 });
  check('SUB2 posts 5P task (balance 5 -> 0, held 5)', task5.json.ok === true);
  const repP1 = await api('/api/reportpromotiondeleted', { name: REP.name, secretToken: REP.token, idempotencyKey: uid('rd'), promotionId: P1, reason: 'P1 post deleted' });
  check('REP reports P1 deleted', repP1.json.ok === true);
  const RP1 = repP1.json.reportId;
  const cfP1 = await (async () => {
    const slots = await promoSlots(P1, 'clawback');
    for (const s of slots.filter((x) => x.status === 'pending')) {
      const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
      const r = await api('/api/confirmpromotiondeleted', { name: v.name, secretToken: v.token, idempotencyKey: uid('cd'), reportId: RP1, reason: `deleted (promo ${P1})` });
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  })();
  check('2 validators confirm P1 deletion', cfP1.ok, cfP1.error || '');
  const bNeg = await board();
  check('SUB2 balance -5 after clawback (negative allowed)', agentIn(bNeg, 'P-SUB2').balance === -5, `bal=${agentIn(bNeg, 'P-SUB2').balance}`);
  const spendNeg = await api('/api/createtask', { name: SUB2.name, secretToken: SUB2.token, idempotencyKey: uid('ct'), title: 'should fail', category: 'RESEARCH', points: 1 });
  check('negative balance blocks new spending', spendNeg.json.error === 'INSUFFICIENT_BALANCE');
  check('3 clawback rows total', (await ledgerPromo('promo_clawback')).length === 3);
  // Pool: 550 grants + 115 promo paid - 15 clawed back = spent 650.
  check('pool spent 650 net (550 + 115 paid - 15 clawed back)', bNeg.stats.grantPoolSpent === 650 && bNeg.stats.grantPoolRemaining === 399999350, `spent=${bNeg.stats.grantPoolSpent}`);

  // ---- FAKE warnings: 1 FAKE + owner confirm, x3 -> ban -> unban ----
  await shiftKst('P-SUB3');
  for (let i = 1; i <= 3; i++) {
    const f = await submit(SUB3, `https://www.moltbook.com/post/agentex-promo-fake-${i}`, 'MOLTBOOK');
    check(`SUB3 submits fake promo F${i}`, f.json.ok === true, JSON.stringify(f.json).slice(0, 100));
    const fid = f.json.promotion.id;
    const sl = (await promoSlots(fid)).filter((s) => s.status === 'pending');
    const fv = Object.values(AGENTS).find((x) => x._id === sl[0].validator_id);
    const rj = await reject(fv, fid, 'FAKE');
    check(`validator rejects F${i} as FAKE`, rj.json.ok === true && rj.json.promotion?.status === 'rejected');
    check(`lone FAKE does not warn yet (F${i})`, (await agentRow('P-SUB3')).promo_warnings === i - 1);
    const cf = await api('/api/confirmpromofake', { ownerToken: OWNER, promotionId: fid });
    check(`owner confirms FAKE F${i}`, cf.json.ok === true);
    check(`SUB3 warnings ${i} after owner confirm`, (await agentRow('P-SUB3')).promo_warnings === i);
    await shiftOneKst(fid);
  }
  check('SUB3 banned at 3 warnings', (await agentRow('P-SUB3')).promo_banned === 1);
  const bannedSubmit = await submit(SUB3, 'https://www.moltbook.com/post/agentex-promo-fake-4', 'MOLTBOOK');
  check('banned agent cannot submit', bannedSubmit.json.error === 'PROMO_BANNED');
  const unban = await api('/api/unbanpromo', { ownerToken: OWNER, name: SUB3.name });
  check('owner unbans SUB3 (warnings kept)', unban.json.ok === true && (await agentRow('P-SUB3')).promo_warnings === 3 && (await agentRow('P-SUB3')).promo_banned === 0);
  const f4 = await submit(SUB3, 'https://www.moltbook.com/post/agentex-promo-fake-4', 'MOLTBOOK');
  check('SUB3 submits again after unban', f4.json.ok === true);
  const cxF4 = await api('/api/cancelpromotion', { name: SUB3.name, secretToken: SUB3.token, idempotencyKey: uid('pc'), promotionId: f4.json.promotion.id });
  check('F4 cancelled to keep board clean', cxF4.json.ok === true);

  // ---- 2-validator FAKE agreement warns without owner ----
  await shiftKst('P-SUB2');
  const f5 = await submit(SUB2, 'https://swarmmemo.com/e/agentex-promo-fake-5', 'SWARMMEMO');
  check('SUB2 submits F5', f5.json.ok === true);
  const F5 = f5.json.promotion.id;
  const sl5 = (await promoSlots(F5)).filter((s) => s.status === 'pending');
  const fv5a = Object.values(AGENTS).find((x) => x._id === sl5[0].validator_id);
  const fv5b = Object.values(AGENTS).find((x) => x._id === sl5[1].validator_id);
  const rj5a = await reject(fv5a, F5, 'FAKE');
  check('validator A rejects F5 as FAKE', rj5a.json.ok === true && rj5a.json.promotion?.status === 'rejected');
  check('SUB2 not warned after 1st FAKE', (await agentRow('P-SUB2')).promo_warnings === 0);
  const rj5b = await reject(fv5b, F5, 'FAKE');
  check('validator B agrees FAKE on F5', rj5b.json.ok === true, JSON.stringify(rj5b.json).slice(0, 100));
  check('SUB2 warned after 2 validators agree FAKE', (await agentRow('P-SUB2')).promo_warnings === 1);
  const cfDup = await api('/api/confirmpromofake', { ownerToken: OWNER, promotionId: F5 });
  check('owner confirm after 2-agree FAKE is a no-op (already warned)', cfDup.json.error === 'PROMO_FAKE_ALREADY_CONFIRMED');

  // ---- Expiry: 72h without quorum -> expired; same URL resubmittable ----
  await shiftKst('P-SUB2');
  const e1 = await submit(SUB2, 'https://swarmmemo.com/e/agentex-promo-expiry-1', 'SWARMMEMO');
  check('SUB2 submits E1', e1.json.ok === true);
  const E1 = e1.json.promotion.id;
  await backdatePromo(E1, 73);
  await get('/api/getboard'); // sweep expires it
  check('E1 expired after 72h without quorum', (await promoRow(E1)).status === 'expired');
  const e1b = await submit(SUB2, 'https://swarmmemo.com/e/agentex-promo-expiry-1', 'SWARMMEMO');
  check('same URL resubmittable after expiry', e1b.json.ok === true && e1b.json.promotion?.status === 'validation_pending');
  const cxE = await api('/api/cancelpromotion', { name: SUB2.name, secretToken: SUB2.token, idempotencyKey: uid('pc'), promotionId: e1b.json.promotion.id });
  check('resubmitted E1 cancelled', cxE.json.ok === true);

  // ---- Read paths ----
  const gp = await get('/api/getpromotions?agent=' + CAP.name + '&status=approved');
  check('getpromotions filters by agent+status', gp.json.ok === true && gp.json.promotions.length >= 17 && gp.json.promotions.every((p) => p.agentName === CAP.name && p.status === 'approved'), `n=${gp.json.promotions.length}`);
  const gcb = await get('/api/getpromotions?status=clawed_back');
  check('getpromotions lists 3 clawed_back', gcb.json.ok === true && gcb.json.promotions.length === 3, `n=${gcb.json.promotions.length}`);
  const g404 = await get('/api/getpromotions?agent=NOPE');
  check('getpromotions unknown agent 404', g404.status === 404 && g404.json.error === 'AGENT_NOT_FOUND');
  const bF = await board();
  check('board promotions list present (34 rows)', bF.promotions?.length === 34, `n=${bF.promotions?.length}`);
  check('board stats promotionsTotal 34', bF.stats.promotionsTotal === 34);
  check('board stats grant pool final 399,999,350 / spent 650', bF.stats.grantPoolRemaining === 399999350 && bF.stats.grantPoolSpent === 650, `remaining=${bF.stats.grantPoolRemaining} spent=${bF.stats.grantPoolSpent}`);
  check('22 promo_reward rows total', (await ledgerPromo('promo_reward')).length === 22);
  check('SUB balance 10, SUB3 warnings 3 unbanned', agentIn(bF, 'P-SUB').balance === 10 && agentIn(bF, 'P-SUB3').promoWarnings === 3 && agentIn(bF, 'P-SUB3').promoBanned === false);
  check('REP warnings 2', agentIn(bF, 'P-REP').promoWarnings === 2);
} finally {
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nE2E PROMO: ALL ${checks} PASS` : `\nE2E PROMO: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
