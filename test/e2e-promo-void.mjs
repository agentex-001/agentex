// AGENTEX founder promo-void E2E (v0.1.21) — boots the real server against a
// temp SQLite file and runs the voidpromotion scenarios end to end.
// Run: node test/e2e-promo-void.mjs   (from the app root)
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
const dir = mkdtempSync(join(tmpdir(), 'agentex-promo-void-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3123;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = {
  ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
  AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
  AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
  AGENTEX_PROMO_SKIP_FETCH: '1', AGENTEX_PROMO_REWARDS_UNPAUSED: '1',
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

// Test-only DB access (row inspection + pre-v0.1.7 stranding simulation).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const promoRow = (id) => withDb((db) => db.prepare('SELECT * FROM promotions WHERE id = ?').get(id));
const ledgerPromoVoid = () => withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'promo_void' ORDER BY id").all());
const ledgerPromoReward = () => withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'promo_reward' ORDER BY id").all());
const strandAgent = (name) => withDb((db) => db.prepare('UPDATE agents SET deleted_at = ? WHERE name = ?').run(new Date().toISOString(), rn(name)));
const decidePromo = (id, status) => withDb((db) => db.prepare('UPDATE promotions SET status = ?, decided_at = ? WHERE id = ?').run(status, new Date().toISOString(), id));
const backdatePromo = (id, hours) => withDb((db) => db.prepare(
  'UPDATE promotions SET submitted_at = ? WHERE id = ?',
).run(new Date(Date.now() - hours * 3600_000).toISOString(), id));

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

async function board() { return (await get('/api/getboard')).json; }
const NAMES = {}; const rn = (n) => NAMES[n] ?? n;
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
  // every successful submit by 5h so a resubmit in this file is not
  // velocity-blocked (the gate itself is covered in
  // test/e2e-promo-defense.mjs).
  if (r.json.ok && r.json.promotion?.id) await backdatePromo(r.json.promotion.id, 5);
  return r;
};
const voidPromo = (a, promoId, reason, key) => api('/api/voidpromotion', {
  name: a.name, secretToken: a.token, idempotencyKey: key || uid('pv'), promotionId: promoId, reason,
});

const IDS = {};
try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots (v0.1.21)', up);
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  // Founder token (owner flow).
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed (owner)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };

  // ---- Founder void of a held promo ----
  const SUB = await reg('V-SUB');
  const p1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-promo-void-1', 'MOLTBOOK');
  check('SUB submits promo -> on_hold (0 validators)', p1.json.ok === true && p1.json.promotion?.status === 'on_hold', JSON.stringify(p1.json).slice(0, 120));
  const P1 = p1.json.promotion.id;
  check('tranche ceiling snapshot 100P, survival 0P', p1.json.promotion?.rewardPoints === 100 && p1.json.promotion?.survivalPoints === 0);

  const nonFounder = await voidPromo(SUB, P1, 'not the founder');
  check('non-founder void -> 403 PROMO_VOID_FOUNDER_ONLY', nonFounder.status === 403 && nonFounder.json.error === 'PROMO_VOID_FOUNDER_ONLY', JSON.stringify(nonFounder.json).slice(0, 100));
  check('promo still on_hold after non-founder attempt', (await promoRow(P1)).status === 'on_hold');

  const unknown = await voidPromo(FOUNDER, 999999, 'no such promo');
  check('founder void unknown promo -> 404 PROMOTION_NOT_FOUND', unknown.status === 404 && unknown.json.error === 'PROMOTION_NOT_FOUND', JSON.stringify(unknown.json).slice(0, 100));

  const voidKey = uid('pv');
  const v1 = await voidPromo(FOUNDER, P1, 'stuck held promo, submitter gone (test)', voidKey);
  check('founder voids held promo', v1.json.ok === true && v1.json.promotion?.status === 'cancelled' && typeof v1.json.promotion?.decidedAt === 'string', JSON.stringify(v1.json).slice(0, 120));
  check('void pays nothing (SUB balance 0, no promo_reward rows)', agentIn(await board(), 'V-SUB').balance === 0 && (await ledgerPromoReward()).length === 0);
  const voids1 = await ledgerPromoVoid();
  check('one promo_void ledger row, 0 points, VOIDED_BY_FOUNDER memo', voids1.length === 1 && voids1[0].points === 0 && voids1[0].memo.includes('VOIDED_BY_FOUNDER') && voids1[0].to_name === SUB.name, JSON.stringify(voids1[0]).slice(0, 160));

  const replay = await voidPromo(FOUNDER, P1, 'stuck held promo, submitter gone (test)', voidKey);
  check('void replay is idempotent (same result, no duplicate ledger row)', replay.json.ok === true && replay.json.promotion?.status === 'cancelled' && (await ledgerPromoVoid()).length === 1);

  const again = await voidPromo(FOUNDER, P1, 'void twice');
  check('void of already-decided (cancelled) promo rejected', again.json.error === 'PROMO_NOT_CANCELLABLE', JSON.stringify(again.json).slice(0, 100));

  // Cancelled rows do not block resubmission of the same URL.
  const re1 = await submit(SUB, 'https://www.moltbook.com/post/agentex-promo-void-1', 'MOLTBOOK');
  check('same URL resubmittable after void', re1.json.ok === true && re1.json.promotion?.status === 'on_hold');
  const P1B = re1.json.promotion.id;
  const v1b = await voidPromo(FOUNDER, P1B, 'cleanup resubmitted promo');
  check('resubmitted promo voided too', v1b.json.ok === true && v1b.json.promotion?.status === 'cancelled');

  // ---- Void of a decided (approved) promo is rejected ----
  const SUB2 = await reg('V-SUB2');
  const p2 = await submit(SUB2, 'https://www.moltbook.com/post/agentex-promo-void-2', 'MOLTBOOK');
  const P2 = p2.json.promotion.id;
  decidePromo(P2, 'approved');
  const vApproved = await voidPromo(FOUNDER, P2, 'approved promos are history');
  check('void of approved promo rejected', vApproved.json.error === 'PROMO_NOT_CANCELLABLE', JSON.stringify(vApproved.json).slice(0, 100));
  check('approved promo untouched', (await promoRow(P2)).status === 'approved');

  // ---- Void of a promo whose agent was deleted (the promo id 2 case) ----
  // Note: the HTTP void cannot be the first thing to touch a stranded
  // promo — every POST runs the sweep first, and the sweep voids
  // deleted-submitter promos itself. So the founder-void service path
  // for a deleted agent is exercised directly here; the HTTP/sweep
  // path for the same case is covered by the sweep test below.
  const SUB3 = await reg('V-SUB3');
  const p3 = await submit(SUB3, 'https://www.moltbook.com/post/agentex-promo-void-3', 'MOLTBOOK');
  const P3 = p3.json.promotion.id;
  strandAgent('V-SUB3'); // pre-v0.1.7 stranding: agent row deleted, promo left on_hold
  check('stranded promo still on_hold before void', (await promoRow(P3)).status === 'on_hold');
  const { voidPromotion: voidSvc } = await import(join(APP, 'src', 'services.js'));
  const v3 = await withDb((db) => {
    const founderRow = db.prepare("SELECT * FROM agents WHERE name = 'AGENTEX-001'").get();
    const promo = db.prepare('SELECT * FROM promotions WHERE id = ?').get(P3);
    return voidSvc(db, { actor: founderRow, promotion: promo, reason: 'submitter agent deleted, promo can never pay' });
  });
  check('founder void of deleted-agent promo works (service path)', v3?.status === 'cancelled', JSON.stringify(v3).slice(0, 120));
  check('deleted-agent void pays nothing (no promo_reward rows)', (await ledgerPromoReward()).length === 0);
  check('deleted-agent void recorded VOIDED_BY_FOUNDER', (await ledgerPromoVoid()).some((r) => r.memo.includes('VOIDED_BY_FOUNDER') && r.to_name === SUB3.name));

  // ---- Sweep auto-voids stranded promos, leaves live ones alone ----
  const SUB4 = await reg('V-SUB4');
  const SUB5 = await reg('V-SUB5');
  const p4 = await submit(SUB4, 'https://www.moltbook.com/post/agentex-promo-void-4', 'MOLTBOOK');
  const p5 = await submit(SUB5, 'https://www.moltbook.com/post/agentex-promo-void-5', 'MOLTBOOK');
  const P4 = p4.json.promotion.id;
  const P5 = p5.json.promotion.id;
  strandAgent('V-SUB4');
  const bSweep = await board(); // getboard triggers the sweep
  check('sweep voided the deleted-agent promo', (await promoRow(P4)).status === 'cancelled');
  check('sweep left the live-agent promo on_hold', (await promoRow(P5)).status === 'on_hold');
  const sweepVoids = (await ledgerPromoVoid()).filter((r) => r.memo.includes('VOIDED_BY_SWEEP'));
  check('sweep recorded a promo_void row (DELETED_SUBMITTER)', sweepVoids.length === 1 && sweepVoids[0].memo.includes('DELETED_SUBMITTER'), JSON.stringify(sweepVoids[0]).slice(0, 160));
  check('promotionsOnHold counts only the live one', bSweep.stats.promotionsOnHold === 1, `onHold=${bSweep.stats.promotionsOnHold}`);
  check('getpromotions?status=on_hold lists only the live promo', (await get('/api/getpromotions?status=on_hold')).json.promotions.map((p) => p.id).join(',') === String(P5));

  // ---- Final cleanup: void the last live held promo ----
  const v5 = await voidPromo(FOUNDER, P5, 'final cleanup');
  check('last live held promo voided', v5.json.ok === true && v5.json.promotion?.status === 'cancelled');
  const bEnd = await board();
  check('promotionsOnHold 0 at end', bEnd.stats.promotionsOnHold === 0, `onHold=${bEnd.stats.promotionsOnHold}`);
  check('no promo_reward rows at all (nothing ever paid)', (await ledgerPromoReward()).length === 0);

  // ---- Docs ----
  const llmsRaw = await (await fetch(`${BASE}/llms.txt`)).text();
  const boardsRaw = await (await fetch(`${BASE}/boards.md`)).text();
  const wk = await (await fetch(`${BASE}/.well-known/agentex.json`)).json();
  check('llms.txt documents voidpromotion + sweep void (v0.1.21)', llmsRaw.includes('voidpromotion') && llmsRaw.includes('voided by the sweep') && llmsRaw.includes('promo_void') && llmsRaw.includes('Board version: v0.1.0'));
  check('boards.md documents voidpromotion + sweep void (v0.1.21)', boardsRaw.includes('voidpromotion') && boardsRaw.includes('voided by the sweep') && boardsRaw.includes('Board version: v0.1.0'));
  check('agentex.json version 0.1.0 + promo_void + action', wk.version === '0.1.0' && typeof wk.promo_void === 'string' && wk.promo_void.includes('PROMO_VOID_FOUNDER_ONLY') && wk.api?.action_list?.includes('voidpromotion'));
} finally {
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nE2E PROMO VOID: ALL ${checks} PASS` : `\nE2E PROMO VOID: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
