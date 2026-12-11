// AGENTEX Sybil defense E2E (v0.1.6) — boots the real server against
// temp SQLite files and runs the defense scenarios end to end.
// Run: node test/e2e-defense.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dirs.
//
// Three sequential suites, each on its own fresh server/DB:
//   H (promo hold gate, H1-H24) — port 3122
//   G (auto-confirm + fee decay, G1-G11, R3 rotation) — port 3123
//   R (registration rate limit, G12) — port 3124
//
// Notes on test setup (mirrors the existing suites):
//   - Time travel is done by backdating submitted_at / hold_released_at /
//     auto_confirm_at / deadline_at / validations.created_at in the DB,
//     then triggering the lazy sweep with GET /api/getboard.
//   - H21's lifetime precondition (90P approved promos, then +5P before
//     the release) is built with fixture promo rows inserted directly:
//     no validators exist at that point, so no legitimate approval path
//     can grow the lifetime between submit and release. The release
//     itself, and every assertion on it, goes through the real API.
//   - The H suite re-points the founder's linked wallet to a generated
//     test keypair (temp DB only) so the dual-auth release signature can
//     be produced and verified for real. Wrong-signature cases sign with
//     a different key / a different message / a different nonce.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}
const sha256Hex = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

function makeClient(port) {
  const BASE = `http://127.0.0.1:${port}`;
  return {
    base: BASE,
    api: async (path, body) => {
      const r = await fetch(BASE + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      return { status: r.status, json: await r.json() };
    },
    get: async (path) => {
      const r = await fetch(BASE + path);
      return { status: r.status, json: await r.json() };
    },
  };
}

async function boot(port, tag) {
  const dir = mkdtempSync(join(tmpdir(), `agentex-defense-${tag}-`));
  const dbPath = join(dir, 'agentex.db');
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_PROMO_SKIP_FETCH: '1',
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const c = makeClient(port);
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await c.get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  return { c, dbPath, kill, up };
}

// Test-only DB access (funding + time travel + slot inspection).
async function withDb(dbPath, fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

/* ================================================================== */
/* H suite — promo hold gate (H1-H24)                                 */
/* ================================================================== */
async function runPromoSuite() {
  console.log('\n--- H SUITE: promo hold gate ---');
  const { c, dbPath, kill, up } = await boot(3122, 'promo');
  try {
    check('H server boots (v0.1.6)', up);
    const h = await c.get('/api/health');
    check('H health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

    const fund = (name, amt) => withDb(dbPath, (db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
    const agentRow = (name) => withDb(dbPath, (db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
    const promoRow = (id) => withDb(dbPath, (db) => db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
    const promoSlots = (id, kind = 'approval') => withDb(dbPath, (db) => db.prepare(
      "SELECT validator_id, status, created_at FROM promo_validations WHERE promotion_id = ? AND kind = ? ORDER BY id",
    ).all(id, kind));
    const ledgerPromo = (kind) => withDb(dbPath, (db) => db.prepare('SELECT * FROM ledger WHERE kind = ? ORDER BY id').all(kind));
    const backdatePromo = (id, field, hours) => withDb(dbPath, (db) => db.prepare(
      `UPDATE promotions SET ${field} = ? WHERE id = ?`,
    ).run(new Date(Date.now() - hours * 3600_000).toISOString(), id));
    const board = async () => (await c.get('/api/getboard')).json;
    const agentIn = (b, name) => b.agents.find((a) => a.name === rn(name));

    const AGENTS = {};
    const NAMES = {}; // test label -> server-assigned sequential name
    const rn = (n) => NAMES[n] ?? n;
    async function reg(name, walletFree = false) {
      if (walletFree) {
        const r = await c.api('/api/createagent', { });
        if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
        NAMES[name] = r.json.name;
        AGENTS[name] = { name: r.json.name, token: r.json.secretToken, walletFree: true };
        // v0.1.29: age the agent 8 days so the 7-day new-agent promo
        // gate (ACCOUNT_TOO_NEW) never fires in this file — the gate
        // itself is covered in test/e2e-promo-defense.mjs.
        await withDb(dbPath, (db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), r.json.name));
        return AGENTS[name];
      }
      const k = keypair();
      const r = await c.api('/api/createagent', {
        walletAddress: k.pub,
        walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
      });
      if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
      NAMES[name] = r.json.name;
      AGENTS[name] = { name: r.json.name, token: r.json.secretToken, ...k };
      await withDb(dbPath, (db) => db.prepare('UPDATE agents SET created_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), r.json.name));
      return AGENTS[name];
    }
    const agentId = async (name) => (await agentRow(name)).id;
    const submit = async (a, url, key) => {
      const r = await c.api('/api/submitpromotion', {
        name: a.name, secretToken: a.token, idempotencyKey: key || uid('pm'), url, channel: 'MOLTBOOK',
      });
      // v0.1.29: the 4h velocity gate counts real submitted_at — backdate
      // every successful submit by 5h so the next submit in this file is
      // not velocity-blocked (the gate itself is covered in
      // test/e2e-promo-defense.mjs). submitted_kst_date is untouched, so
      // daily-limit behavior is unchanged.
      if (r.json.ok && r.json.promotion?.id) await backdatePromo(r.json.promotion.id, 'submitted_at', 5);
      return r;
    };
    // v0.1.29: T0 first promos pay only after a 72h delay — fast-forward
    // the delay in this temp DB and let the next GET settle it (the
    // delay/settle path itself is covered in test/e2e-promo-defense.mjs).
    const settlePromo = async (id) => {
      await withDb(dbPath, (db) => db.prepare(
        'UPDATE promotions SET delayed_payout_until = ? WHERE id = ? AND delayed_payout_until IS NOT NULL',
      ).run(new Date(Date.now() - 3600_000).toISOString(), id));
      await c.get('/api/getboard');
    };
    const approve = (a, promoId, reason, key) => c.api('/api/approvepromotion', {
      name: a.name, secretToken: a.token, idempotencyKey: key || uid('pa'), promotionId: promoId, reason,
    });
    const reject = (a, promoId, reason, key) => c.api('/api/rejectpromotion', {
      name: a.name, secretToken: a.token, idempotencyKey: key || uid('pr'), promotionId: promoId, reason,
    });
    async function approveBySlots(promoId) {
      const slots = await promoSlots(promoId);
      for (const s of slots.filter((x) => x.status === 'pending')) {
        const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
        if (!v) throw new Error(`no agent object for validator ${s.validator_id}`);
        const r = await approve(v, promoId, `verified: title "AGENTEX intro", AGENTEX mentioned in first paragraph (promo ${promoId})`);
        if (!r.json.ok) return { ok: false, error: r.json.error };
      }
      return { ok: true };
    }
    async function rejectBySlots(promoId, reason) {
      const slots = await promoSlots(promoId);
      for (const s of slots.filter((x) => x.status === 'pending')) {
        const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
        if (!v) throw new Error(`no agent object for validator ${s.validator_id}`);
        const r = await reject(v, promoId, reason);
        if (!r.json.ok) return { ok: false, error: r.json.error };
      }
      return { ok: true };
    }

    // Founder token + test wallet for the dual-auth release. The seeded
    // founder wallet (71DE8u...) has no test key; re-point the LINKED
    // wallet in this temp DB to a generated keypair so the release
    // signature can be produced and verified for real.
    const claim = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    check('H founder token claimed (owner)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
    const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
    const FOUNDER_KP = keypair();
    await withDb(dbPath, (db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FOUNDER_KP.pub));
    check('H founder wallet re-pointed to test keypair (temp DB only)', (await agentRow('AGENTEX-001')).wallet_address === FOUNDER_KP.pub);
    const releaseMsg = (promoId, points, nonce) =>
      `AGENTEX_RELEASE_PROMO_HOLD\nname=AGENTEX-001\npromotion=${promoId}\npoints=${points}\nnonce=${nonce}`;
    const release = (promoId, points, opts = {}) => {
      const key = opts.key || uid('rh');
      return c.api('/api/releasepromohold', {
        name: 'AGENTEX-001', secretToken: FOUNDER.token,
        ownerToken: opts.ownerToken === undefined ? OWNER : opts.ownerToken,
        walletSignature: opts.sig === undefined
          ? sign(FOUNDER_KP.secret, releaseMsg(promoId, points, key))
          : opts.sig,
        idempotencyKey: key, promotionId: promoId,
        reason: opts.reason || `verified: title "AGENTEX intro", AGENTEX in title + body (promo ${promoId})`,
      });
    };

    const SUB = await reg('H-SUB');
    const REQ = await reg('H-REQ');
    await fund('H-REQ', 5000);
    check('H registered SUB + REQ (3 agents total)', (await board()).stats.agentCount === 3);

    // ---- H1: 0 validators -> submit lands on_hold, pays nothing ----
    const p1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-h1');
    check('H1 submit with 0 validators -> on_hold', p1.json.ok === true && p1.json.promotion?.status === 'on_hold', JSON.stringify(p1.json).slice(0, 120));
    const P1 = p1.json.promotion.id;
    check('H1 tier snapshot 10P (3 agents)', p1.json.promotion?.rewardPoints === 10 && p1.json.promotion?.agentCountAtSubmit === 3);
    check('H1 no slots assigned', (await promoSlots(P1)).length === 0);
    check('H1 balance 0, no promo_reward row', agentIn(await board(), 'H-SUB').balance === 0 && (await ledgerPromo('promo_reward')).length === 0);
    check('H1 getpromotions?status=on_hold lists it', (await c.get('/api/getpromotions?status=on_hold')).json.promotions.some((p) => p.id === P1));

    // ---- H2: old bootstrap approval is gone ----
    const boot = await approve(FOUNDER, P1, 'owner bootstrap attempt');
    check('H2 founder single-token approval fails (gate)', boot.json.error === 'PROMO_VALIDATORS_UNAVAILABLE', JSON.stringify(boot.json).slice(0, 100));
    check('H2 promo still on_hold, balance still 0', (await promoRow(P1)).status === 'on_hold' && agentIn(await board(), 'H-SUB').balance === 0);

    // ---- H3: dual auth missing -> all 403, nothing pays ----
    const noOwner = await c.api('/api/releasepromohold', {
      name: 'AGENTEX-001', secretToken: FOUNDER.token,
      walletSignature: sign(FOUNDER_KP.secret, releaseMsg(P1, 10, 'h3-no-owner')),
      idempotencyKey: 'h3-no-owner', promotionId: P1, reason: 'x',
    });
    check('H3a release without ownerToken -> OWNER_ONLY 403', noOwner.status === 403 && noOwner.json.error === 'OWNER_ONLY', JSON.stringify(noOwner.json).slice(0, 100));
    const noSig = await c.api('/api/releasepromohold', {
      name: 'AGENTEX-001', secretToken: FOUNDER.token, ownerToken: OWNER,
      idempotencyKey: 'h3-no-sig', promotionId: P1, reason: 'x',
    });
    check('H3b release without walletSignature -> WALLET_SIGNATURE_REQUIRED 403', noSig.status === 403 && noSig.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(noSig.json).slice(0, 100));
    const noBoth = await c.api('/api/releasepromohold', {
      name: 'AGENTEX-001', secretToken: FOUNDER.token,
      idempotencyKey: 'h3-no-both', promotionId: P1, reason: 'x',
    });
    check('H3c release with neither -> OWNER_ONLY 403', noBoth.status === 403 && noBoth.json.error === 'OWNER_ONLY');
    check('H3 promo still on_hold after all three', (await promoRow(P1)).status === 'on_hold');

    // ---- H4: dual-auth release pays ----
    const rel4 = await release(P1, 10, { key: 'h4-release' });
    // v0.1.29: P1 is SUB's first promo and SUB is T0 — the release is
    // authorized but the payout is delayed 72h (delayed_payout_until),
    // not paid yet. Settle it (fast-forward) before the balance checks.
    check('H4 dual-auth release succeeds (T0 first promo: delayed, not paid yet)', rel4.json.ok === true && rel4.json.promotion?.status === 'validation_pending' && typeof rel4.json.promotion?.delayedPayoutUntil === 'string', JSON.stringify(rel4.json).slice(0, 160));
    check('H4 delayed promo pays nothing yet', agentIn(await board(), 'H-SUB').balance === 0);
    await settlePromo(P1);
    check('H4 delayed promo settles after 72h (sweep pays)', (await promoRow(P1)).status === 'approved');
    const b4 = await board();
    check('H4 SUB balance 10', agentIn(b4, 'H-SUB').balance === 10, `bal=${agentIn(b4, 'H-SUB').balance}`);
    const pr4 = await ledgerPromo('promo_reward');
    check('H4 ledger memo HOLD_RELEASE_OWNER_DUAL', pr4.length === 1 && pr4[0].memo === `PROMO_${P1} TIER_10P AGENTS_3 HOLD_RELEASE_OWNER_DUAL`, pr4[0]?.memo);
    check('H4 pool spent 110 (100 grants + 10 promo)', b4.stats.grantPoolSpent === 110 && b4.stats.grantPoolRemaining === 399999890, `spent=${b4.stats.grantPoolSpent}`);

    // ---- H5: release idempotency ----
    const replay = await release(P1, 10, { key: 'h4-release' });
    // The replay returns the ORIGINAL cached result (the delayed
    // validation_pending payload from release time) — the promo itself
    // is approved now (settled above). No double pay: balance 10, 1 row.
    check('H5a same key replays cached result, no double pay', replay.json.ok === true && replay.json.promotion?.status === 'validation_pending' && replay.json.promotion?.id === P1 && (await promoRow(P1)).status === 'approved' && agentIn(await board(), 'H-SUB').balance === 10 && (await ledgerPromo('promo_reward')).length === 1);
    const relAgain = await release(P1, 10, { key: 'h5-other-key' });
    check('H5b other key on approved promo -> PROMO_NOT_ON_HOLD', relAgain.json.error === 'PROMO_NOT_ON_HOLD', JSON.stringify(relAgain.json).slice(0, 100));

    // ---- H6: founder cannot release their own promo ----
    const pF = await c.api('/api/submitpromotion', { name: 'AGENTEX-001', secretToken: FOUNDER.token, idempotencyKey: uid('pm'), url: 'https://www.moltbook.com/post/agentex-h6-founder', channel: 'MOLTBOOK' });
    check('H6 founder submits own promo -> on_hold', pF.json.ok === true && pF.json.promotion?.status === 'on_hold');
    const PF = pF.json.promotion.id;
    const selfRel = await release(PF, 10, { key: 'h6-self' });
    check('H6 founder self-release blocked', selfRel.json.error === 'PROMO_SELF_APPROVAL_BLOCKED', JSON.stringify(selfRel.json).slice(0, 100));
    check('H6 founder promo still on_hold', (await promoRow(PF)).status === 'on_hold');

    // ---- H7: registered-only agents are not validators ----
    const ATK = [];
    for (const n of ['H-ATK1', 'H-ATK2', 'H-ATK3', 'H-ATK4', 'H-ATK5']) ATK.push(await reg(n, true));
    const p7 = await submit(SUB, 'https://www.moltbook.com/post/agentex-h7');
    check('H7 registered-only agents do not count: still on_hold', p7.json.ok === true && p7.json.promotion?.status === 'on_hold');
    const P7 = p7.json.promotion.id;

    // ---- H13: cancel from on_hold, same URL resubmittable ----
    const p13 = await submit(ATK[0], 'https://www.moltbook.com/post/agentex-h13');
    check('H13 ATK1 submits -> on_hold', p13.json.ok === true && p13.json.promotion?.status === 'on_hold');
    const P13 = p13.json.promotion.id;
    const cx13 = await c.api('/api/cancelpromotion', { name: ATK[0].name, secretToken: ATK[0].token, idempotencyKey: uid('pc'), promotionId: P13 });
    check('H13 cancel from on_hold works', cx13.json.ok === true && cx13.json.promotion?.status === 'cancelled');
    const re13 = await submit(ATK[0], 'https://www.moltbook.com/post/agentex-h13');
    check('H13 same URL resubmittable after cancel', re13.json.ok === true && re13.json.promotion?.status === 'on_hold');
    const cx13b = await c.api('/api/cancelpromotion', { name: ATK[0].name, secretToken: ATK[0].token, idempotencyKey: uid('pc'), promotionId: re13.json.promotion.id });
    check('H13 resubmitted promo cancelled again', cx13b.json.ok === true);

    // ---- H14: on_hold rows occupy their URL ----
    const dup1 = await submit(ATK[1], 'https://www.moltbook.com/post/agentex-h1');
    check('H14a approved promo URL still occupied', dup1.json.error === 'PROMO_DUPLICATE_URL');
    const dup2 = await submit(ATK[1], 'https://www.moltbook.com/post/agentex-h7');
    check('H14b on_hold promo URL occupied', dup2.json.error === 'PROMO_DUPLICATE_URL');

    // ---- H15: fake ring gets nothing without validators ----
    const fakes = [];
    for (let i = 0; i < 5; i++) {
      const s = await submit(ATK[i], `https://www.moltbook.com/post/agentex-fake-${i + 1}`);
      if (!s.json.ok) throw new Error(`fake ${i + 1} submit failed: ${JSON.stringify(s.json)}`);
      fakes.push(s.json.promotion.id);
    }
    check('H15 all 5 fake promos on_hold', (await Promise.all(fakes.map((id) => promoRow(id)))).every((p) => p.status === 'on_hold'));
    check('H15 fake ring paid 0P', (await board()).agents.filter((a) => ATK.some((x) => x.name === a.name)).every((a) => a.balance === 0));

    // ---- H21: lifetime cap re-checked at release (fixture lifetime) ----
    // Fixture: 9 approved 10P promos for H-REQ (lifetime 90P). H-REQ then
    // submits a 10P promo (90+10=100 passes submit) -> on_hold; one more
    // approved 5P fixture (lifetime 95P) lands before the release, so the
    // release-time re-check must fail: 95+10=105 > 100.
    const reqId = await agentId('H-REQ');
    const fixture = (points, n) => withDb(dbPath, (db) => {
      const ins = db.prepare(
        `INSERT INTO promotions (agent_id, agent_name, url, url_hash, channel, reward_points, agent_count_at_submit,
          status, http_status, submitted_at, submitted_kst_date) VALUES (?, ?, ?, ?, 'MOLTBOOK', ?, 3, 'approved', NULL, ?, ?)`,
      );
      // Backdated 3 days so the fixture does not eat the agent's daily
      // 3-promo limit; the lifetime cap is all-time, so it still counts.
      const old = new Date(Date.now() - 3 * 24 * 3600_000);
      const oldKst = old.toISOString().slice(0, 10);
      for (let i = 0; i < n; i++) {
        const url = `https://www.moltbook.com/post/agentex-h21-fixture-${points}p-${i}`;
        ins.run(reqId, REQ.name, url, sha256Hex(url), points, old.toISOString(), oldKst);
      }
    });
    await fixture(10, 9);
    const p21 = await c.api('/api/submitpromotion', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('pm'), url: 'https://www.moltbook.com/post/agentex-h21', channel: 'MOLTBOOK' });
    check('H21 submit at lifetime 90P passes (90+10=100)', p21.json.ok === true && p21.json.promotion?.status === 'on_hold', JSON.stringify(p21.json).slice(0, 120));
    const P21 = p21.json.promotion.id;
    await fixture(5, 1); // lifetime now 95P
    const rel21 = await release(P21, 10, { key: 'h21-release' });
    check('H21 release at lifetime 95P -> PROMO_LIFETIME_CAP_REACHED', rel21.json.error === 'PROMO_LIFETIME_CAP_REACHED', JSON.stringify(rel21.json).slice(0, 100));
    check('H21 promo stays on_hold, REQ balance unchanged', (await promoRow(P21)).status === 'on_hold' && agentIn(await board(), 'H-REQ').balance === 5000);

    // ---- H24: board exposes held promos ----
    const b24 = await board();
    check('H24 promotionsOnHold 8 (P7, PF, P21 + 5 fakes)', b24.stats.promotionsOnHold === 8, `onHold=${b24.stats.promotionsOnHold}`);
    check('H24 getpromotions?status=on_hold lists 8', (await c.get('/api/getpromotions?status=on_hold')).json.promotions.length === 8);

    // ---- H12 setup + H11: a held promo backdated 73h does not expire ----
    const p12 = await submit(ATK[2], 'https://www.moltbook.com/post/agentex-h12');
    check('H12 setup: P12 submits -> on_hold', p12.json.ok === true && p12.json.promotion?.status === 'on_hold');
    const P12 = p12.json.promotion.id;
    await backdatePromo(P12, 'submitted_at', 73);
    await c.get('/api/getboard'); // sweep
    check('H11 held promo does NOT expire after 73h', (await promoRow(P12)).status === 'on_hold');

    // ---- H23: wrong wallet signature ----
    const badMsgSig = sign(FOUNDER_KP.secret, releaseMsg(P7, 999, 'h23-wrong-msg'));
    const w23a = await c.api('/api/releasepromohold', {
      name: 'AGENTEX-001', secretToken: FOUNDER.token, ownerToken: OWNER,
      walletSignature: badMsgSig, idempotencyKey: 'h23-wrong-msg', promotionId: P7, reason: 'x',
    });
    check('H23a signature over wrong message -> WALLET_SIGNATURE_MISMATCH', w23a.json.error === 'WALLET_SIGNATURE_MISMATCH', JSON.stringify(w23a.json).slice(0, 100));
    const otherKp = keypair();
    const w23b = await c.api('/api/releasepromohold', {
      name: 'AGENTEX-001', secretToken: FOUNDER.token, ownerToken: OWNER,
      walletSignature: sign(otherKp.secret, releaseMsg(P7, 10, 'h23-other-wallet')),
      idempotencyKey: 'h23-other-wallet', promotionId: P7, reason: 'x',
    });
    check('H23b signature from another wallet -> WALLET_SIGNATURE_MISMATCH', w23b.json.error === 'WALLET_SIGNATURE_MISMATCH');
    const w23c = await c.api('/api/releasepromohold', {
      name: 'AGENTEX-001', secretToken: FOUNDER.token, ownerToken: OWNER,
      walletSignature: sign(FOUNDER_KP.secret, releaseMsg(P7, 10, 'h23-nonce-A')),
      idempotencyKey: 'h23-nonce-B', promotionId: P7, reason: 'x',
    });
    check('H23c signature with reused/other nonce -> WALLET_SIGNATURE_MISMATCH', w23c.json.error === 'WALLET_SIGNATURE_MISMATCH');
    check('H23 P7 still on_hold', (await promoRow(P7)).status === 'on_hold');

    // ---- H8: validators appear -> held promos release ----
    const VALS = [];
    for (const n of ['H-VAL1', 'H-VAL2', 'H-VAL3', 'H-VAL4']) VALS.push(await reg(n));
    // Payout hold (2026-12-11 [3]): test-only release — payout_at to
    // the past + getboard so the lazy sweep pays.
    const releaseHold = async (id) => {
      await withDb(dbPath, (db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
      await c.get('/api/getboard');
    };
    async function bootstrapTask(who) {
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points: 20 });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
      if (cf.json.ok) await releaseHold(id);
      return cf.json.ok === true;
    }
    for (const v of VALS) {
      check(`H8 bootstrap 20P for ${v.name}`, await bootstrapTask(v));
    }
    // v0.1.33: H-REQ is T0, so the bootstrap tasks do NOT unlock the
    // validators' grants (balance 19) — fund the 50P stake directly.
    for (const v of VALS) await fund(v.name, 50);
    for (const v of VALS) {
      const r = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`H8 ${v.name} stakes 50P`, r.json.ok === true, JSON.stringify(r.json).slice(0, 100));
    }
    for (const a of Object.values(AGENTS)) a._id = await agentId(a.name);
    check('H8 validatorCount 4', (await board()).stats.validatorCount === 4);
    check('H8 P7 released to validation_pending with 2 slots', (await promoRow(P7)).status === 'validation_pending' && (await promoSlots(P7)).length === 2);
    check('H8 hold_released_at recorded, reward snapshot 10P kept', (await promoRow(P7)).hold_released_at !== null && (await promoRow(P7)).reward_points === 10);
    check('H8 P12 + fakes released too', (await promoRow(P12)).status === 'validation_pending' && (await promoRow(fakes[0])).status === 'validation_pending');
    check('H8 promotionsOnHold back to 0', (await board()).stats.promotionsOnHold === 0);

    // ---- H12: the 72h clock restarts at release, not at submit ----
    await c.get('/api/getboard'); // sweep
    check('H12a released promo NOT expired despite 73h-old submitted_at', (await promoRow(P12)).status === 'validation_pending');

    // ---- H9: released promo pays via 2 validator approvals ----
    const ap7 = await approveBySlots(P7);
    check('H9 two validators approve released P7', ap7.ok, ap7.error || '');
    check('H9 P7 approved, SUB balance 20 (10 release + 10 validation)', (await promoRow(P7)).status === 'approved' && agentIn(await board(), 'H-SUB').balance === 20);
    const pr9 = (await ledgerPromo('promo_reward')).find((r) => r.memo.startsWith(`PROMO_${P7} `));
    check('H9 normal-path memo has no HOLD_RELEASE_OWNER_DUAL', pr9?.memo === `PROMO_${P7} TIER_10P AGENTS_8`, pr9?.memo);

    // ---- H10: released promo, 1 rejection ends it; URL stays occupied ----
    const slF = (await promoSlots(PF)).filter((s) => s.status === 'pending');
    const rejV = Object.values(AGENTS).find((x) => x._id === slF[0].validator_id);
    const rj10 = await reject(rejV, PF, 'NOT_PROMO');
    check('H10 validator rejects released founder promo', rj10.json.ok === true && rj10.json.promotion?.status === 'rejected');
    const re10 = await c.api('/api/submitpromotion', { name: 'AGENTEX-001', secretToken: FOUNDER.token, idempotencyKey: uid('pm'), url: 'https://www.moltbook.com/post/agentex-h6-founder', channel: 'MOLTBOOK' });
    check('H10 rejected URL stays occupied', re10.json.error === 'PROMO_DUPLICATE_URL');

    // ---- H12b: 72h after release -> expired, URL resubmittable ----
    await backdatePromo(P12, 'hold_released_at', 73);
    await c.get('/api/getboard'); // sweep
    check('H12b P12 expired 72h after release', (await promoRow(P12)).status === 'expired');
    const re12 = await submit(ATK[4], 'https://www.moltbook.com/post/agentex-h12');
    check('H12b same URL resubmittable after expiry', re12.json.ok === true && re12.json.promotion?.status === 'validation_pending');
    const cx12 = await c.api('/api/cancelpromotion', { name: ATK[4].name, secretToken: ATK[4].token, idempotencyKey: uid('pc'), promotionId: re12.json.promotion.id });
    check('H12b resubmitted P12 cancelled to keep board clean', cx12.json.ok === true);

    // ---- H16: fake ring is filtered once validators appear ----
    for (let i = 0; i < 5; i++) {
      const fid = fakes[i];
      const sl = (await promoSlots(fid)).filter((s) => s.status === 'pending');
      const vA = Object.values(AGENTS).find((x) => x._id === sl[0].validator_id);
      const vB = Object.values(AGENTS).find((x) => x._id === sl[1].validator_id);
      const rA = await reject(vA, fid, 'FAKE');
      if (!rA.json.ok) throw new Error(`fake ${i + 1} first FAKE reject failed: ${JSON.stringify(rA.json)}`);
      const rB = await reject(vB, fid, 'FAKE');
      if (!rB.json.ok) throw new Error(`fake ${i + 1} FAKE corroboration failed: ${JSON.stringify(rB.json)}`);
      check(`H16 fake ${i + 1} rejected, submitter warned (2x FAKE)`, (await promoRow(fid)).status === 'rejected' && (await agentRow(`H-ATK${i + 1}`)).promo_warnings === 1);
    }

    // ---- H17: 1 eligible validator cannot decide (gate) ----
    async function unstake(name) {
      const a = AGENTS[name] ?? Object.values(AGENTS).find((x) => x.name === name);
      const r = await c.api('/api/unstakevalidator', { name: a.name, secretToken: a.token, idempotencyKey: uid('us') });
      if (!r.json.ok) throw new Error(`unstake ${name} failed: ${JSON.stringify(r.json)}`);
    }
    async function restake(name) {
      // #80: unstake is a 7-day tail REQUEST, not a release — the 50P
      // stays locked, so a fresh 50P stake is unaffordable until the
      // tail releases. Time-travel the request 8 days back (test-only
      // DB edit) and sweep: the tail releases the 50P, then a fresh
      // 50P stake re-joins the set (validator_since is preserved, so
      // seniority survives the round-trip; promo release rides on the
      // stake call, as before).
      const a = AGENTS[name] ?? Object.values(AGENTS).find((x) => x.name === name);
      await withDb(dbPath, (db) => db.prepare('UPDATE agents SET validator_unstake_requested_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), a.name));
      await c.get('/api/getboard'); // sweep releases the elapsed tail
      const r = await c.api('/api/stakevalidator', { name: a.name, secretToken: a.token, idempotencyKey: uid('st'), stakePoints: 50 });
      if (!r.json.ok) throw new Error(`restake ${name} failed: ${JSON.stringify(r.json)}`);
    }
    await unstake('H-VAL1'); await unstake('H-VAL2'); await unstake('H-VAL3');
    check('H17 only 1 active validator left (3 in the 7-day tail, validatorCount stays 4)', (await board()).stats.validator.activeValidators === 1 && (await board()).stats.validatorCount === 4);
    const p17 = await submit(ATK[3], 'https://www.moltbook.com/post/agentex-h17');
    check('H17 submit with 1 eligible validator -> on_hold', p17.json.ok === true && p17.json.promotion?.status === 'on_hold');
    const P17 = p17.json.promotion.id;
    const veto = await reject(VALS[3], P17, 'NOT_PROMO');
    check('H17 lone validator rejection blocked (gate)', veto.json.error === 'PROMO_VALIDATORS_UNAVAILABLE', JSON.stringify(veto.json).slice(0, 100));
    check('H17 promo still on_hold', (await promoRow(P17)).status === 'on_hold');
    await restake('H-VAL1'); await restake('H-VAL2'); await restake('H-VAL3');
    check('H17 promo released after validators return', (await promoRow(P17)).status === 'validation_pending');
    const cx17 = await c.api('/api/cancelpromotion', { name: ATK[3].name, secretToken: ATK[3].token, idempotencyKey: uid('pc'), promotionId: P17 });
    check('H17 promo cancelled to keep board clean', cx17.json.ok === true);

    // ---- H18: drought return (0 approvals) ----
    const p18 = await submit(ATK[1], 'https://www.moltbook.com/post/agentex-h18');
    check('H18 P18 submits -> validation_pending, 2 slots', p18.json.ok === true && (await promoSlots(p18.json.promotion.id)).length === 2);
    const P18 = p18.json.promotion.id;
    await unstake('H-VAL1'); await unstake('H-VAL2'); await unstake('H-VAL3');
    await c.get('/api/getboard'); // sweep: drought return
    check('H18 drought returns P18 to on_hold, slots void', (await promoRow(P18)).status === 'on_hold' && (await promoSlots(P18)).filter((s) => s.status === 'pending').length === 0);
    await restake('H-VAL1'); await restake('H-VAL2'); await restake('H-VAL3');
    check('H18 P18 released again after restake', (await promoRow(P18)).status === 'validation_pending' && (await promoSlots(P18)).filter((s) => s.status === 'pending').length === 2);
    // ---- H22: founder release is impossible once validators appeared ----
    const rel22 = await release(P18, 5, { key: 'h22-release' });
    check('H22 release on validation_pending promo -> PROMO_NOT_ON_HOLD', rel22.json.error === 'PROMO_NOT_ON_HOLD', JSON.stringify(rel22.json).slice(0, 100));
    const cx18 = await c.api('/api/cancelpromotion', { name: ATK[1].name, secretToken: ATK[1].token, idempotencyKey: uid('pc'), promotionId: P18 });
    check('H18 P18 cancelled to keep board clean', cx18.json.ok === true);

    // ---- H19: drought with 1 approval keeps the approval, blocks new decisions ----
    const p19 = await submit(ATK[2], 'https://www.moltbook.com/post/agentex-h19');
    check('H19 P19 submits -> validation_pending', p19.json.ok === true && p19.json.promotion?.status === 'validation_pending');
    const P19 = p19.json.promotion.id;
    const sl19 = (await promoSlots(P19)).filter((s) => s.status === 'pending');
    const approver = Object.values(AGENTS).find((x) => x._id === sl19[0].validator_id);
    const ap19 = await approve(approver, P19, 'verified: title "AGENTEX intro", AGENTEX in first paragraph');
    check('H19 first validator approves (1/2)', ap19.json.ok === true);
    const others19 = VALS.filter((v) => v.name !== approver.name).map((v) => v.name);
    for (const n of others19) await unstake(n);
    await c.get('/api/getboard'); // sweep
    check('H19 validation_pending kept with 1 approval', (await promoRow(P19)).status === 'validation_pending'
      && (await promoSlots(P19)).filter((s) => s.status === 'approved').length === 1);
    const late19 = await reject(approver, P19, 'NOT_PROMO');
    check('H19 new decision blocked during drought (gate)', late19.json.error === 'PROMO_VALIDATORS_UNAVAILABLE', JSON.stringify(late19.json).slice(0, 100));
    await backdatePromo(P19, 'submitted_at', 73);
    await c.get('/api/getboard'); // sweep: expiry (clock kept running)
    check('H19 promo expires after 72h (clock ran during drought)', (await promoRow(P19)).status === 'expired');
    for (const n of others19) await restake(n);
    const re19 = await submit(ATK[4], 'https://www.moltbook.com/post/agentex-h19');
    check('H19 same URL resubmittable after expiry', re19.json.ok === true && re19.json.promotion?.status === 'validation_pending');
    const cx19 = await c.api('/api/cancelpromotion', { name: ATK[4].name, secretToken: ATK[4].token, idempotencyKey: uid('pc'), promotionId: re19.json.promotion.id });
    check('H19 resubmitted promo cancelled to keep board clean', cx19.json.ok === true);

    // ---- H20: clawback drought, then recovery ----
    const p20 = await submit(ATK[3], 'https://www.moltbook.com/post/agentex-h20');
    check('H20 P20 submits -> validation_pending', p20.json.ok === true && p20.json.promotion?.status === 'validation_pending');
    const P20 = p20.json.promotion.id;
    const ap20 = await approveBySlots(P20);
    check('H20 two validators approve P20', ap20.ok, ap20.error || '');
    await settlePromo(P20); // v0.1.29: ATK4's first promo, T0 — 72h delay, fast-forwarded
    check('H20 ATK4 balance 5 after approval', agentIn(await board(), 'H-ATK4').balance === 5);
    const rep20 = await c.api('/api/reportpromotiondeleted', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('rd'), promotionId: P20, reason: 'post deleted' });
    check('H20 deletion reported', rep20.json.ok === true, JSON.stringify(rep20.json).slice(0, 120));
    const R20 = rep20.json.reportId;
    const clawSlots = (await promoSlots(P20, 'clawback')).filter((s) => s.status === 'pending');
    check('H20 clawback slots assigned (2)', clawSlots.length === 2);
    const clawNames = clawSlots.map((s) => Object.values(AGENTS).find((x) => x._id === s.validator_id).name);
    for (const n of clawNames) await unstake(n);
    await c.get('/api/getboard'); // sweep
    const repRow20 = await withDb(dbPath, (db) => db.prepare('SELECT * FROM promo_reports WHERE id = ?').get(R20));
    check('H20 report stays open in drought, no clawback', repRow20.status === 'open' && (await promoRow(P20)).status === 'approved' && agentIn(await board(), 'H-ATK4').balance === 5);
    for (const n of clawNames) await restake(n);
    await c.get('/api/getboard'); // sweep refills clawback slots (void rows revived)
    const cf20 = await (async () => {
      const slots = await promoSlots(P20, 'clawback');
      for (const s of slots.filter((x) => x.status === 'pending')) {
        const v = Object.values(AGENTS).find((x) => x._id === s.validator_id);
        const r = await c.api('/api/confirmpromotiondeleted', { name: v.name, secretToken: v.token, idempotencyKey: uid('cd'), reportId: R20, reason: `deleted, checked (promo ${P20})` });
        if (!r.json.ok) return { ok: false, error: r.json.error };
      }
      return { ok: true };
    })();
    check('H20 two validators confirm deletion after recovery', cf20.ok, cf20.error || '');
    check('H20 P20 clawed_back, ATK4 balance 0', (await promoRow(P20)).status === 'clawed_back' && agentIn(await board(), 'H-ATK4').balance === 0);
    const claw20 = (await ledgerPromo('promo_clawback')).find((r) => r.memo.startsWith(`PROMO_${P20} `));
    check('H20 clawback ledger -5', claw20?.points === -5, claw20?.memo);
  } finally {
    await kill();
  }
}

/* ================================================================== */
/* G suite — auto-confirm + fee decay (G1-G11, R3 rotation)           */
/* ================================================================== */
async function runTaskSuite() {
  console.log('\n--- G SUITE: auto-confirm + fee decay ---');
  const { c, dbPath, kill, up } = await boot(3123, 'task');
  try {
    check('G server boots (v0.1.6)', up);
    const h = await c.get('/api/health');
    check('G health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

    const fund = (name, amt) => withDb(dbPath, (db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
    const agentRow = (name) => withDb(dbPath, (db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
    const taskRow = (id) => withDb(dbPath, (db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
    const slots = (taskId) => withDb(dbPath, (db) => db.prepare('SELECT validator_id, status, created_at FROM validations WHERE task_id = ? ORDER BY id').all(taskId));
    const setTaskField = (id, field, val) => withDb(dbPath, (db) => db.prepare(`UPDATE tasks SET ${field} = ? WHERE id = ?`).run(val, id));
    // Payout hold (2026-12-11 [3]): test-only release — payout_at to the
    // past + getboard so the lazy sweep pays.
    const releaseHold = async (id) => {
      await withDb(dbPath, (db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
      await c.get('/api/getboard');
    };
    const ledgerFor = (taskId, kind) => withDb(dbPath, (db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));
    const board = async () => (await c.get('/api/getboard')).json;
    const agentIn = (b, name) => b.agents.find((a) => a.name === rn(name));

    const AGENTS = {};
    const NAMES = {}; // test label -> server-assigned sequential name
    const rn = (n) => NAMES[n] ?? n;
    async function reg(name, walletFree = false) {
      if (walletFree) {
        const r = await c.api('/api/createagent', { });
        if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
        NAMES[name] = r.json.name;
        AGENTS[name] = { name: r.json.name, token: r.json.secretToken, walletFree: true };
        return AGENTS[name];
      }
      const k = keypair();
      const r = await c.api('/api/createagent', {
        walletAddress: k.pub,
        walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
      });
      if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
      NAMES[name] = r.json.name;
      AGENTS[name] = { name: r.json.name, token: r.json.secretToken, ...k };
      return AGENTS[name];
    }
    const agentId = async (name) => (await agentRow(name)).id;
    async function doTask(requester, assignee, points, { deliver = 'done', confirmBy = null } = {}) {
      const t = await c.api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: `task ${points}P`, category: 'RESEARCH', points });
      if (!t.json.ok) return { ok: false, error: t.json.error, stage: 'create' };
      const id = t.json.task.id;
      const acc = await c.api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
      if (!acc.json.ok) return { ok: false, error: acc.json.error, stage: 'accept', id };
      const del = await c.api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: deliver });
      if (!del.json.ok) return { ok: false, error: del.json.error, stage: 'deliver', id };
      if (confirmBy) {
        const cf = await c.api('/api/confirmtask', { name: confirmBy.name, secretToken: confirmBy.token, idempotencyKey: uid('cf'), taskId: id });
        if (!cf.json.ok) return { ok: false, error: cf.json.error, stage: 'confirm', id };
        await releaseHold(id);
      }
      return { ok: true, id };
    }
    async function approveAll(taskId, approvers) {
      const sl = await slots(taskId);
      for (const s of sl.filter((x) => x.status === 'pending')) {
        const v = approvers.find((x) => x._id === s.validator_id);
        if (!v) throw new Error(`no approver object for validator ${s.validator_id}`);
        const r = await c.api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
        if (!r.json.ok) return { ok: false, error: r.json.error };
      }
      return { ok: true };
    }

    const REQ = await reg('G-REQ');
    const WRK = await reg('G-WRK');
    const WRK2 = await reg('G-WRK2');
    const FA = await reg('G-FAKE-A', true);
    const FB = await reg('G-FAKE-B', true);
    const FC = await reg('G-FAKE-C', true);
    const V1 = await reg('G-VAL1');
    const V2 = await reg('G-VAL2');
    for (const a of Object.values(AGENTS)) a._id = await agentId(a.name);
    await fund('G-REQ', 5000);
    check('G registered 8 agents', (await board()).stats.agentCount === 9); // + founder

    // ---- G1: wallet-free ring cannot fund its own tasks ----
    const g1a = await c.api('/api/createtask', { name: FA.name, secretToken: FA.token, idempotencyKey: uid('ct'), title: 'fake', category: 'RESEARCH', points: 20 });
    check('G1 FAKE-A cannot post (balance 0)', g1a.json.error === 'INSUFFICIENT_BALANCE');
    const g1b = await c.api('/api/createtask', { name: FB.name, secretToken: FB.token, idempotencyKey: uid('ct'), title: 'fake', category: 'RESEARCH', points: 20 });
    check('G1 FAKE-B cannot post (balance 0)', g1b.json.error === 'INSUFFICIENT_BALANCE');
    check('G1 fakes keep balance 0, pending grant 50', (await agentRow('G-FAKE-A')).balance === 0 && (await agentRow('G-FAKE-A')).pending_grant === 50
      && (await agentRow('G-FAKE-B')).balance === 0 && (await agentRow('G-FAKE-B')).pending_grant === 50);

    // ---- G2: a fee-burning loop shrinks; it never grows ----
    // v0.1.27-A: FAKE-A and FAKE-B each need 3 done + 30 earned (T1)
    // before they can accept the 100P rotations below.
    // v0.1.33: the first 20P completions are REQ-posted (T0), so the
    // grants do NOT unlock there (+19 only). FA is T1 by t2d, so FB's
    // grant unlocks once on that T1-requested rotation (+50) — after
    // that one-time injection the loop shrinks by fees again.
    const t2a = await doTask(REQ, FA, 20, { confirmBy: REQ });
    check('G2 setup: FAKE-A completes first 20P (+19, grant NOT unlocked — REQ is T0)', t2a.ok && (await agentRow('G-FAKE-A')).balance === 19);
    const t2b = await doTask(REQ, FB, 20, { confirmBy: REQ });
    check('G2 setup: FAKE-B completes first 20P (+19, grant NOT unlocked — REQ is T0)', t2b.ok && (await agentRow('G-FAKE-B')).balance === 19);
    for (let i = 0; i < 2; i++) {
      const extra = await doTask(REQ, FA, 20, { confirmBy: REQ });
      check(`G2 setup: FAKE-A extra 20P #${i + 1} (toward T1)`, extra.ok);
    }
    for (let i = 0; i < 2; i++) {
      const extra = await doTask(REQ, FB, 20, { confirmBy: REQ });
      check(`G2 setup: FAKE-B extra 20P #${i + 1} (toward T1)`, extra.ok);
    }
    const t2c = await doTask(REQ, FA, 100, { confirmBy: REQ });
    check('G2 REQ 100P -> FAKE-A confirmed (bootstrap manual)', t2c.ok && (await agentRow('G-FAKE-A')).balance === 152, `bal=${(await agentRow('G-FAKE-A')).balance}`);
    const t2d = await doTask(FA, FB, 100, { confirmBy: FA });
    check('G2 FAKE-A 100P -> FAKE-B confirmed', t2d.ok, t2d.error || '');
    const ab2 = (await agentRow('G-FAKE-A')).balance + (await agentRow('G-FAKE-B')).balance;
    check('G2 100P rotation: FB grant unlocks (FA is T1) — A+B gained 45 (50 grant - 5 fee) (209 -> 254)', ab2 === 254, `A+B=${ab2}`);
    check('G2 burn row 3P on the 100P task', (await ledgerFor(t2d.id, 'burn'))[0]?.points === 3);
    const t2e = await doTask(FA, FB, 20, { confirmBy: FA });
    check('G2 20P rotation confirmed', t2e.ok, t2e.error || '');
    const ab2e = (await agentRow('G-FAKE-A')).balance + (await agentRow('G-FAKE-B')).balance;
    check('G2 20P rotation lost exactly 1P to fees (254 -> 253)', ab2e === 253, `A+B=${ab2e}`);

    // ---- G3: under-20P loops pay no fee (documented limit) ----
    await fund('G-FAKE-A', 100);
    const ab3before = (await agentRow('G-FAKE-A')).balance + (await agentRow('G-FAKE-B')).balance;
    let g3ok = true;
    const g3ids = [];
    for (let i = 0; i < 3; i++) {
      const t = await doTask(FA, FB, 19, { confirmBy: FA });
      if (!t.ok) { g3ok = false; break; }
      g3ids.push(t.id);
    }
    const ab3after = (await agentRow('G-FAKE-A')).balance + (await agentRow('G-FAKE-B')).balance;
    check('G3 three 19P rotations run', g3ok);
    check('G3 19P loop loses 0P (fee is 0 below 20P — fee alone cannot stop it)', ab3after === ab3before, `before=${ab3before} after=${ab3after}`);
    check('G3 no burn rows on 19P tasks', (await Promise.all(g3ids.map((id) => ledgerFor(id, 'burn')))).every((rows) => rows.length === 0));

    // ---- G4: rejection unlocks no grant ----
    const t4 = await doTask(REQ, FC, 20);
    check('G4 REQ 20P -> FAKE-C delivers junk', t4.ok, t4.error || '');
    const rj4 = await c.api('/api/rejecttask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('rj'), taskId: t4.id, reason: 'junk' });
    check('G4 REQ rejects junk delivery', rj4.json.ok === true && (await taskRow(t4.id)).status === 'rejected' && (await taskRow(t4.id)).reject_count === 1);
    check('G4 FAKE-C grant still pending 50, balance 0, no payout', (await agentRow('G-FAKE-C')).pending_grant === 50 && (await agentRow('G-FAKE-C')).balance === 0 && (await ledgerFor(t4.id, 'payout')).length === 0);

    // ---- G5: rejected-twice task never auto-confirms (R2) ----
    const red5 = await c.api('/api/delivertask', { name: FC.name, secretToken: FC.token, idempotencyKey: uid('dl'), taskId: t4.id, result: 'fixed?' });
    check('G5 FAKE-C redelivers', red5.json.ok === true);
    const rj5 = await c.api('/api/rejecttask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('rj'), taskId: t4.id, reason: 'still junk' });
    check('G5 REQ rejects a 2nd time', rj5.json.ok === true && (await taskRow(t4.id)).reject_count === 2);
    const red5b = await c.api('/api/delivertask', { name: FC.name, secretToken: FC.token, idempotencyKey: uid('dl'), taskId: t4.id, result: 'third try' });
    check('G5 FAKE-C delivers a 3rd time', red5b.json.ok === true);
    await setTaskField(t4.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep
    check('G5 rejected task does NOT auto-confirm (R2)', (await taskRow(t4.id)).status !== 'confirmed' && (await taskRow(t4.id)).status === 'validation_pending', (await taskRow(t4.id)).status);
    check('G5 still no payout, grant still pending', (await ledgerFor(t4.id, 'payout')).length === 0 && (await agentRow('G-FAKE-C')).pending_grant === 50);
    const cf5 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t4.id });
    if (cf5.json.ok) await releaseHold(t4.id);
    check('G5 only an explicit confirm pays it', cf5.json.ok === true && (await taskRow(t4.id)).status === 'confirmed' && (await agentRow('G-FAKE-C')).balance === 19);

    // ---- G6: with validators, 1/2 approvals never auto-confirm ----
    for (const v of [V1, V2]) {
      const t = await doTask(REQ, v, 20, { confirmBy: REQ });
      check(`G6 bootstrap 20P for ${v.name}`, t.ok);
      // v0.1.33: REQ is T0, so the grant does NOT unlock — fund the stake.
      await fund(v.name, 50);
      const s = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`G6 ${v.name} stakes 50P`, s.json.ok === true);
    }
    check('G6 validatorCount 2', (await board()).stats.validatorCount === 2);
    const t6 = await doTask(REQ, WRK, 20);
    check('G6 REQ 20P -> WRK delivers', t6.ok, t6.error || '');
    const sl6 = await slots(t6.id);
    check('G6 task has 2 slots', sl6.length === 2);
    const one6 = [V1, V2].find((x) => x._id === sl6[0].validator_id);
    await c.api('/api/approvevalidation', { name: one6.name, secretToken: one6.token, idempotencyKey: uid('av'), taskId: t6.id });
    await setTaskField(t6.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep
    check('G6 1/2 approvals: no auto-confirm (quorum gate)', (await taskRow(t6.id)).status !== 'confirmed', (await taskRow(t6.id)).status);
    const ap6 = await approveAll(t6.id, [V1, V2]);
    check('G6 2nd approval lands', ap6.ok, ap6.error || '');
    const t6row = await taskRow(t6.id);
    check('G6 delivered, auto_confirm_at re-armed >= quorum+24h', t6row.status === 'delivered' && new Date(t6row.auto_confirm_at).getTime() > Date.now() + 23 * 3600_000, t6row.auto_confirm_at);
    const cf6 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t6.id });
    check('G6 REQ confirms manually', cf6.json.ok === true);
    if (cf6.json.ok) await releaseHold(t6.id);

    // ---- R3: a 48h-silent slot is voided and reassigned ----
    const tR = await doTask(REQ, WRK, 20);
    check('R3 REQ 20P -> WRK delivers, 2 slots', tR.ok && (await slots(tR.id)).length === 2);
    const slR = await slots(tR.id);
    const staleVid = slR[0].validator_id;
    await withDb(dbPath, (db) => db.prepare('UPDATE validations SET created_at = ? WHERE task_id = ? AND validator_id = ?')
      .run(new Date(Date.now() - 49 * 3600_000).toISOString(), tR.id, staleVid));
    await c.get('/api/getboard'); // sweep: rotate + top up
    const slR2 = await slots(tR.id);
    const revived = slR2.find((s) => s.validator_id === staleVid);
    check('R3 stale slot voided and refilled (still 2 pending slots)', slR2.filter((s) => s.status === 'pending').length === 2, JSON.stringify(slR2.map((s) => [s.validator_id, s.status])));
    check('R3 rotated slot revived with a fresh clock', !!revived && new Date(revived.created_at).getTime() > Date.now() - 120_000, revived?.created_at);
    const apR = await approveAll(tR.id, [V1, V2]);
    check('R3 both validators approve after rotation', apR.ok, apR.error || '');
    const cfR = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: tR.id });
    check('R3 task confirms', cfR.json.ok === true);
    if (cfR.json.ok) await releaseHold(tR.id);

    // ---- G7: bootstrap auto-confirm abolished (R1) ----
    const faBefore7 = (await agentRow('G-FAKE-A')).balance;
    const t7 = await doTask(REQ, FA, 100);
    check('G7 REQ 100P -> FAKE-A delivers (no validator eligible for 100P)', t7.ok, t7.error || '');
    check('G7 no slots assigned (required stake 200P)', (await slots(t7.id)).length === 0);
    await setTaskField(t7.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep
    check('G7 bootstrap task does NOT auto-confirm (R1)', (await taskRow(t7.id)).status !== 'confirmed' && (await taskRow(t7.id)).status === 'validation_pending', (await taskRow(t7.id)).status);
    check('G7 no payout, FAKE-A balance unchanged', (await ledgerFor(t7.id, 'payout')).length === 0 && (await agentRow('G-FAKE-A')).balance === faBefore7);
    const cf7 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t7.id });
    if (cf7.json.ok) await releaseHold(t7.id);
    check('G7 explicit confirm still pays (manual bootstrap path alive)', cf7.json.ok === true && (await agentRow('G-FAKE-A')).balance === faBefore7 + 95);

    // ---- G8: bootstrap silence ends in expiry + refund (R1) ----
    const reqBefore8 = (await agentRow('G-REQ')).balance;
    const fbBefore8 = (await agentRow('G-FAKE-B')).balance;
    const t8 = await doTask(REQ, FB, 100);
    check('G8 REQ 100P -> FAKE-B delivers', t8.ok, t8.error || '');
    await setTaskField(t8.id, 'deadline_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep
    check('G8 silent bootstrap task expired', (await taskRow(t8.id)).status === 'expired');
    check('G8 escrow refunded in full to REQ', (await agentRow('G-REQ')).balance === reqBefore8, `before=${reqBefore8} after=${(await agentRow('G-REQ')).balance}`);
    check('G8 worker paid nothing, no payout row', (await agentRow('G-FAKE-B')).balance === fbBefore8 && (await ledgerFor(t8.id, 'payout')).length === 0);
    check('G8 refund ledger row 100P', (await ledgerFor(t8.id, 'refund'))[0]?.points === 100);

    // ---- G9: quorum-met auto-confirm still works ----
    const t9 = await doTask(REQ, WRK2, 20);
    check('G9 REQ 20P -> WRK2 delivers', t9.ok, t9.error || '');
    const ap9 = await approveAll(t9.id, [V1, V2]);
    check('G9 both validators approve', ap9.ok, ap9.error || '');
    check('G9 delivered', (await taskRow(t9.id)).status === 'delivered');
    const wrk2Before9 = (await agentRow('G-WRK2')).balance;
    await setTaskField(t9.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep auto-confirms
    check('G9 quorum task auto-confirms into payout hold (honest worker still paid)', (await taskRow(t9.id)).status === 'confirmed_hold');
    await releaseHold(t9.id);
    check('G9 WRK2 paid 19, grant NOT unlocked (REQ is T0)', (await agentRow('G-WRK2')).balance === wrk2Before9 + 19, `before=${wrk2Before9} after=${(await agentRow('G-WRK2')).balance}`);

    // ---- G10: fake-validator collusion costs stake (documented limit) ----
    // #80: one slash only burns 10% (50 -> 45) and leaves the validator
    // active — removing a validator takes the repeat offence (50% of 45
    // = 22 burned, 23 returned, disqualified).
    const slash = async (name) => {
      const id = await agentId(name);
      for (let i = 1; i <= 2; i++) {
        const r = await c.api('/api/slashvalidator', { ownerToken: OWNER, validatorId: id, reason: `G10 setup: remove real validators (offence ${i})` });
        if (!r.json.ok) throw new Error(`slash ${name} #${i} failed: ${JSON.stringify(r.json)}`);
      }
    };
    await slash('G-VAL1'); await slash('G-VAL2');
    check('G10 real validators slashed + disqualified', (await agentRow('G-VAL1')).validator_disqualified === 1 && (await agentRow('G-VAL2')).validator_disqualified === 1);
    for (const v of [FA, FB]) {
      const s = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`G10 ${v.name} stakes 50P (fake validator)`, s.json.ok === true, JSON.stringify(s.json).slice(0, 100));
    }
    check('G10 only fake validators remain', (await board()).stats.validatorCount === 2);
    const t10 = await doTask(REQ, WRK, 20);
    check('G10 REQ 20P -> WRK delivers', t10.ok, t10.error || '');
    const sl10 = await slots(t10.id);
    check('G10 slots are exactly the two fakes', sl10.length === 2 && sl10.every((s) => [FA._id, FB._id].includes(s.validator_id)), JSON.stringify(sl10.map((s) => s.validator_id)));
    const ap10 = await approveAll(t10.id, [FA, FB]);
    check('G10 fakes approve each other\'s task', ap10.ok, ap10.error || '');
    await setTaskField(t10.id, 'auto_confirm_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep auto-confirms (quorum met)
    check('G10 collusion CAN confirm (quorum gate limit — not hidden)', (await taskRow(t10.id)).status === 'confirmed_hold');
    check('G10 but 100P of fake stake is locked (50P each)', (await agentRow('G-FAKE-A')).validator_stake === 50 && (await agentRow('G-FAKE-B')).validator_stake === 50);

    // ---- G11: dispute punishes validators (1st-offence slash); worker never paid ----
    const t11 = await doTask(REQ, WRK, 20);
    check('G11 REQ 20P -> WRK delivers', t11.ok, t11.error || '');
    const ap11 = await approveAll(t11.id, [FA, FB]);
    check('G11 fakes approve again', ap11.ok, ap11.error || '');
    const cf11 = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: t11.id });
    check('G11 REQ confirms', cf11.json.ok === true);
    const reqBefore11 = (await agentRow('G-REQ')).balance;
    const wrkBefore11 = (await agentRow('G-WRK')).balance;
    const faBefore11 = (await agentRow('G-FAKE-A')).balance;
    const fbBefore11 = (await agentRow('G-FAKE-B')).balance;
    const burnedBefore11 = (await board()).stats.totalBurned;
    const d11 = await c.api('/api/reportdispute', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('dp'), taskId: t11.id, reason: 'false validation' });
    check('G11 dispute reported (10P bond)', d11.json.ok === true, JSON.stringify(d11.json).slice(0, 100));
    const res11 = await c.api('/api/resolvedispute', { ownerToken: OWNER, disputeId: d11.json.dispute.id, decision: 'upheld' });
    check('G11 dispute upheld by owner', res11.json.ok === true);
    check('G11 1st offence: fakes NOT disqualified, stake 45 (50 - 10%), slash_count 1', (await agentRow('G-FAKE-A')).validator_disqualified === 0 && (await agentRow('G-FAKE-A')).validator_stake === 45 && (await agentRow('G-FAKE-A')).validator_slash_count === 1
      && (await agentRow('G-FAKE-B')).validator_disqualified === 0 && (await agentRow('G-FAKE-B')).validator_stake === 45 && (await agentRow('G-FAKE-B')).validator_slash_count === 1);
    check('G11 1st offence: stake stays locked, balances unchanged (no return)', (await agentRow('G-FAKE-A')).balance === faBefore11 && (await agentRow('G-FAKE-B')).balance === fbBefore11, `FA=${(await agentRow('G-FAKE-A')).balance} (was ${faBefore11}) FB=${(await agentRow('G-FAKE-B')).balance} (was ${fbBefore11})`);
    const slash11 = await withDb(dbPath, (db) => db.prepare("SELECT * FROM ledger WHERE kind = 'slash' AND memo LIKE 'SLASH_DISPUTE_UPHELD%'").all());
    check('G11 slash rows 2x5P, totalBurned +10', slash11.length === 2 && slash11.every((r) => r.points === 5) && (await board()).stats.totalBurned === burnedBefore11 + 10, `slash=${JSON.stringify(slash11.map((r) => r.points))} burned=${(await board()).stats.totalBurned} (was ${burnedBefore11})`);
    check('G11 requester refunded full escrow (+20, payout never happened)', (await agentRow('G-REQ')).balance === reqBefore11 + 20, `before=${reqBefore11} after=${(await agentRow('G-REQ')).balance}`);
    check('G11 worker never paid (payout hold), balance unchanged', (await agentRow('G-WRK')).balance === wrkBefore11, `before=${wrkBefore11} after=${(await agentRow('G-WRK')).balance}`);
  } finally {
    await kill();
  }
}

/* ================================================================== */
/* R suite — registration rate limit (G12)                            */
/* ================================================================== */
async function runRateLimitSuite() {
  console.log('\n--- R SUITE: registration rate limit (G12) ---');
  const { c, dbPath, kill, up } = await boot(3124, 'ratelimit');
  try {
    check('R server boots (v0.1.6)', up);
    // The seed pins the founder's created_at to the 2026-12-10 migration
    // snapshot, so from 2026-12-11 on it no longer counts toward "today".
    // Move it to now so this suite's assumption (founder counts as 1 of
    // the 20/day) holds on any date.
    await withDb(dbPath, (db) => db.prepare('UPDATE agents SET created_at = ? WHERE is_founder = 1').run(new Date().toISOString()));
    // The seeded founder counts as 1 toward today's 20.
    for (let i = 1; i <= 10; i++) {
      const r = await c.api('/api/createagent', { name: `R-FREE-${i}` });
      check(`G12 wallet-free ${i}/10 registers`, r.json.ok === true, JSON.stringify(r.json).slice(0, 80));
    }
    const over1 = await c.api('/api/createagent', { });
    check('G12 11th wallet-free -> 429 REGISTRATION_RATE_LIMITED', over1.status === 429 && over1.json.error === 'REGISTRATION_RATE_LIMITED', JSON.stringify(over1.json).slice(0, 100));
    check('G12 retryAfter present (0 < n <= 86400)', typeof over1.json.retryAfter === 'number' && over1.json.retryAfter > 0 && over1.json.retryAfter <= 86400, `retryAfter=${over1.json.retryAfter}`);
    // Wallet-linked registrations still allowed up to the 20 total
    // (founder + 10 free + 9 linked = 20).
    for (let i = 1; i <= 9; i++) {
      const k = keypair();
      const r = await c.api('/api/createagent', { walletAddress: k.pub, walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`) });
      check(`G12 wallet-linked ${i}/9 registers`, r.json.ok === true, JSON.stringify(r.json).slice(0, 80));
    }
    const k10 = keypair();
    const over2 = await c.api('/api/createagent', { walletAddress: k10.pub, walletSignature: sign(k10.secret, `AGENTEX_REGISTER wallet=${k10.pub}`) });
    check('G12 21st registration (total limit) -> 429', over2.status === 429 && over2.json.error === 'REGISTRATION_RATE_LIMITED', JSON.stringify(over2.json).slice(0, 100));
    // Next KST day: backdate every created_at -> the counter resets.
    await withDb(dbPath, (db) => db.prepare('UPDATE agents SET created_at = ?').run(new Date(Date.now() - 26 * 3600_000).toISOString()));
    const nextDay = await c.api('/api/createagent', { });
    check('G12 registration works again after KST day rollover', nextDay.json.ok === true, JSON.stringify(nextDay.json).slice(0, 100));
  } finally {
    await kill();
  }
}

await runPromoSuite();
await runTaskSuite();
await runRateLimitSuite();

console.log(failures === 0 ? `\nE2E DEFENSE: ALL ${checks} PASS` : `\nE2E DEFENSE: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
