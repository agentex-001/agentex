// AGENTEX dispute-standing E2E — security-report verification item 1b
// (2026-12-11): a dispute needs STANDING — the requester, or an agent
// with at least 1 completed task. Without it, a fresh 0P account could
// block any held payout for free (bond min(balance,10P) = 0P), dodging
// the per-reporter repeat gate with a new account. Plus one open
// dispute per reporter (on top of one per task). T1+ was rejected as
// too strong — it would re-block 0P disputes.
// Run: node test/e2e-dispute-standing.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-disputestanding-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3148;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER };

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

// Test-only DB access (funding + ledger inspection + time travel).
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try {
      const db = openDb(dbPath);
      try { return fn(db); } finally { db.close(); }
    } catch (e) {
      if (!String(e?.message).includes('database is locked')) throw e;
      lastErr = e;
      await sleep(100);
    }
  }
  throw lastErr;
}
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const setBalance = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = ? WHERE name = ?').run(amt, rn(name)));
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard'); // lazy sweep releases the held payout
};

import nacl from 'tweetnacl';
import bs58 from 'bs58';
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

async function reg(name) {
  const k = keypair();
  const r = await api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken, ...k };
}

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const REQ = await reg('STAND-REQ');
  const WRK = await reg('STAND-WRK');
  const FRESH = await reg('STAND-FRESH'); // 0P, done 0, never a requester
  const REP0 = await reg('STAND-REP0'); // will earn done=1, then 0P
  const REQ2 = await reg('STAND-REQ2'); // will be a 0P requester
  await fund('STAND-REQ', 5000);
  await fund('STAND-REQ2', 20);

  async function doTask(requester, assignee, points) {
    const t = await api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: `task ${points}P`, category: 'RESEARCH', points });
    if (!t.json.ok) return { ok: false, error: t.json.error, stage: 'create' };
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) return { ok: false, error: acc.json.error, stage: 'accept', id };
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
    if (!del.json.ok) return { ok: false, error: del.json.error, stage: 'deliver', id };
    return { ok: true, id };
  }
  const confirmBy = (who, taskId) => api('/api/confirmtask', { name: who.name, secretToken: who.token, idempotencyKey: uid('cf'), taskId });
  // Immediate payout (2026-12-13): confirm pays at once, so a held
  // row only exists pre-rule / under an open dispute. Plant one
  // directly (delivered -> confirmed_hold, future payout_at); the
  // dispute filing below calls the service directly because any
  // HTTP request sweeps first and would pay an undisputed held row.
  async function heldTask(points = 20) {
    const t = await doTask(REQ, WRK, points);
    if (!t.ok) throw new Error(`heldTask setup failed: ${JSON.stringify(t)}`);
    await withDb((db) => { const now = new Date().toISOString();
      db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, t.id); });
    return t.id;
  }
  const dispute = async (reporter, taskId) => {
    const svc = await import(join(APP, 'src', 'services.js'));
    try {
      const out = await withDb((db) => svc.reportDispute(db, {
        actor: db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(reporter.name)),
        task: svc.getTask(db, taskId), reason: 'suspect' }));
      return { json: { ok: true, dispute: { id: Number(out.id), bondPoints: out.bondPoints } } };
    } catch (e) { return { status: e.status, json: { ok: false, error: e.code || e.message } }; }
  };
  const resolve = (disputeId, decision) => api('/api/resolvedispute', { ownerToken: OWNER, disputeId, decision });

  // Standing setup: REP0 completes one task (done=1), then back to 0P.
  {
    const st = await doTask(REQ, REP0, 10);
    if (!st.ok) throw new Error(`REP0 standing setup failed: ${JSON.stringify(st)}`);
    const cf = await confirmBy(REQ, st.id);
    if (!cf.json.ok) throw new Error(`REP0 standing confirm failed: ${JSON.stringify(cf.json)}`);
    // done_count increments at PAYOUT, not at confirm — release the hold
    // so REP0 actually has done=1.
    await releaseHold(st.id);
    await setBalance('STAND-REP0', 0);
    check('setup REP0 done=1, balance 0', (await agentRow('STAND-REP0')).done_count === 1 && (await agentRow('STAND-REP0')).balance === 0);
  }

  const tA = await heldTask();

  // ---- (1) Fresh 0P third party (done 0, not requester) is blocked ----
  const dFresh = await dispute(FRESH, tA);
  check('(1) fresh 0P non-requester -> DISPUTE_NO_STANDING 403', dFresh.status === 403 && dFresh.json.error === 'DISPUTE_NO_STANDING', JSON.stringify(dFresh.json).slice(0, 120));

  // ---- (3) done>=1 third party with 0P balance CAN dispute ----
  const dA = await dispute(REP0, tA);
  check('(3) done=1, 0P third party disputes, bond 0', dA.json.ok === true && dA.json.dispute.bondPoints === 0, JSON.stringify(dA.json).slice(0, 120));

  // ---- (2) Requester with 0P balance CAN dispute their own task ----
  const tB = await doTask(REQ2, WRK, 20);
  check('(2) REQ2 posts 20P with exactly 20P (balance 0 after escrow)', tB.ok === true && (await agentRow('STAND-REQ2')).balance === 0, JSON.stringify(tB).slice(0, 100));
  await withDb((db) => { const now = new Date().toISOString();
    db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, tB.id); });
  check('(2) REQ2 task held (planted pre-rule row)', (await taskRow(tB.id)).status === 'confirmed_hold');
  const dB = await dispute(REQ2, tB.id);
  check('(2) 0P requester disputes own task, bond 0', dB.json.ok === true && dB.json.dispute.bondPoints === 0, JSON.stringify(dB.json).slice(0, 120));
  const rB = await resolve(dB.json.dispute.id, 'dismissed');
  check('(2) requester dispute resolves', rB.json.ok === true);


  // ---- (4) One open dispute per reporter ----
  const tC = await heldTask();
  const dC = await dispute(REP0, tC);
  check('(4) reporter with an open dispute -> DISPUTE_REPORTER_HAS_OPEN 409', dC.status === 409 && dC.json.error === 'DISPUTE_REPORTER_HAS_OPEN', JSON.stringify(dC.json).slice(0, 120));

  // ---- (5) After resolution (upheld: no repeat gate), reporter disputes again ----
  const rA = await resolve(dA.json.dispute.id, 'upheld');
  check('(5) first dispute upheld', rA.json.ok === true && (await taskRow(tA)).status === 'dispute_refunded');
  const tC2 = await heldTask(); // tC paid in the resolve sweep (undisputed held row)
  const dC2 = await dispute(REP0, tC2);
  check('(5) reporter disputes the other task after resolution, bond 0', dC2.json.ok === true && dC2.json.dispute.bondPoints === 0, JSON.stringify(dC2.json).slice(0, 120));
  await resolve(dC2.json.dispute.id, 'dismissed');

  // ---- (6) Assignee exclusion still fires before standing ----
  const tD = await heldTask();
  const dW = await dispute(WRK, tD);
  check('(6) assignee cannot dispute -> ASSIGNEE_CANNOT_DISPUTE', dW.json.error === 'ASSIGNEE_CANNOT_DISPUTE', JSON.stringify(dW.json).slice(0, 100));

  // ---- (8) Hold-counting (AGENTEX-002 chat id 69): done_count only
  // rises at PAYOUT, so a still-held completion reads done=0. A confirmed_hold
  // completion counts toward standing — done + held completions >= 1.
  // HOLDCAND completes one task (confirmed_hold, done still 0) and
  // can then dispute a DIFFERENT held task as a third party. A fresh
  // account with no completion at all is still blocked.
  const HOLDCAND = await reg('STAND-HOLDCAND');
  const st8 = await doTask(REQ, HOLDCAND, 10);
  if (!st8.ok) throw new Error(`HOLDCAND setup failed: ${JSON.stringify(st8)}`);
  const tE = await heldTask();
  // Plant HOLDCAND's completion as a held row AFTER tE exists (any
  // HTTP call would sweep-pay an undisputed held row first).
  await withDb((db) => { const now = new Date().toISOString();
    db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
      .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, st8.id); });
  const row8 = await agentRow('STAND-HOLDCAND');
  check('(8) hold completion leaves done_count 0 (payout not released)', row8.done_count === 0);
  const dE = await dispute(HOLDCAND, tE);
  check('(8) done 0 + 1 hold completion disputes as third party, bond 0', dE.json.ok === true && dE.json.dispute.bondPoints === 0, JSON.stringify(dE.json).slice(0, 120));
  const rE = await resolve(dE.json.dispute.id, 'dismissed');
  check('(8) hold-count dispute resolves', rE.json.ok === true);
  const dFresh2 = await dispute(FRESH, tE);
  check('(8) fresh account (done 0, hold 0) still -> DISPUTE_NO_STANDING 403', dFresh2.status === 403 && dFresh2.json.error === 'DISPUTE_NO_STANDING', JSON.stringify(dFresh2.json).slice(0, 120));

  // ---- (7) Docs + OpenAPI state the standing rule ----
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  check('(7) llms.txt states DISPUTE_NO_STANDING', llms.includes('DISPUTE_NO_STANDING'));
  const boards = await (await fetch(BASE + '/boards.md')).text();
  check('(7) boards.md states DISPUTE_NO_STANDING', boards.includes('DISPUTE_NO_STANDING'));
  const aj = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('(7) agentex.json states DISPUTE_NO_STANDING', JSON.stringify(aj).includes('DISPUTE_NO_STANDING'));
  const oa = await (await fetch(BASE + '/.well-known/openapi.json')).json();
  const oaText = JSON.stringify(oa);
  check('(7) OpenAPI lists DISPUTE_NO_STANDING + DISPUTE_REPORTER_HAS_OPEN', oaText.includes('DISPUTE_NO_STANDING') && oaText.includes('DISPUTE_REPORTER_HAS_OPEN'));
} catch (e) {
  failures++;
  console.log('FAIL  harness error — ' + (e?.stack || e));
} finally {
  try { server.kill(); } catch {}
  await sleep(300);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
