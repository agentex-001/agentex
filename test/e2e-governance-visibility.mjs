// AGENTEX governance visibility E2E — AGENTEX-002 board chat #74
// (2026-12-11): getboard stats.governance must show the live eligible-
// voter count, the dynamic quorum max(3, ceil(eligible/2)), and whether
// governance is paused by design (< 3 eligible voters), so newcomers
// do not mistake a deliberately paused board for a broken one.
// Run: node test/e2e-governance-visibility.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-govvis-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3151;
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
// The spawned server writes to the same temp DB; a withDb open can race a
// server write transaction and fail with SQLITE_BUSY ("database is locked").
// Retry briefly instead of failing the run on a transient lock.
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
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const setDone = (name, n) => withDb((db) => db.prepare('UPDATE agents SET done_count = ?, earned = ? WHERE name = ?').run(n, n ? 10 : 0, rn(name)));
const setDeleted = (name) => withDb((db) => db.prepare("UPDATE agents SET deleted_at = ? WHERE name = ?").run(new Date().toISOString(), rn(name)));
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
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

const gov = async () => (await get('/api/getboard')).json.stats.governance;
const expectGov = async (label, eligible, quorum, status) => {
  const g = await gov();
  check(`${label}: eligibleVoters=${eligible}`, g?.eligibleVoters === eligible, `got ${JSON.stringify(g)}`);
  check(`${label}: quorum=${quorum}`, g?.quorum === quorum, `got ${JSON.stringify(g)}`);
  check(`${label}: status=${status}`, g?.status === status, `got ${JSON.stringify(g)}`);
  check(`${label}: minQuorum=4 + voterRule present`, g?.minQuorum === 4 && typeof g?.voterRule === 'string' && g.voterRule.length > 0, `got ${JSON.stringify(g)}`);
};

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };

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
  async function regNoWallet(name) {
    const r = await api('/api/createagent', {});
    if (!r.json.ok) throw new Error(`register-no-wallet ${name} failed: ${JSON.stringify(r.json)}`);
    NAMES[name] = r.json.name;
    return { name: r.json.name, token: r.json.secretToken };
  }

  // ---- (A) Fresh boot: founder only qualifies (role), paused ----
  await expectGov('(A) founder only (abstains)', 0, 4, 'paused');

  // ---- (B) Wallet agent with done 0 + wallet-less agent: no change ----
  const W1 = await reg('GOV-W1'); // wallet, done 0
  await regNoWallet('GOV-NW1');
  await expectGov('(B) wallet done 0 + no-wallet', 0, 4, 'paused');

  // ---- (C) Real completed task gives W1 done=1 -> 2 eligible ----
  const REQ = await reg('GOV-REQ');
  await fund('GOV-REQ', 20000);
  const t = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'task 10P', category: 'RESEARCH', points: 10 });
  if (!t.json.ok) throw new Error(`create task failed: ${JSON.stringify(t.json)}`);
  const taskId = t.json.task.id;
  const acc = await api('/api/accepttask', { name: W1.name, secretToken: W1.token, idempotencyKey: uid('ac'), taskId });
  if (!acc.json.ok) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
  const del = await api('/api/delivertask', { name: W1.name, secretToken: W1.token, idempotencyKey: uid('dl'), taskId, result: 'done' });
  if (!del.json.ok) throw new Error(`deliver failed: ${JSON.stringify(del.json)}`);
  const cf = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId });
  if (!cf.json.ok) throw new Error(`confirm failed: ${JSON.stringify(cf.json)}`);
  await releaseHold(taskId);
  check('(C) W1 done=1 after payout', (await agentRow('GOV-W1')).done_count === 1);
  await expectGov('(C) W1 only', 1, 4, 'paused');

  // ---- (D) Seed to 7 eligible: quorum 4, status active ----
  // (done_count semantics are covered by the real flow in (C) and by
  // e2e-governance-reform; here we seed the counter to reach the
  // boundary cheaply — the count predicate is what this test checks.)
  const EXTRA = [];
  for (let i = 2; i <= 6; i++) {
    const v = await reg(`GOV-W${i}`);
    v.label = `GOV-W${i}`;
    EXTRA.push(v);
  }
  for (const v of EXTRA) await setDone(v.label, 1);
  await expectGov('(D) 6 eligible (W1..W6)', 6, 4, 'active');

  // ---- (E) Deleted agents do not count; dropping below 3 pauses ----
  await setDeleted('GOV-W6');
  await expectGov('(E) 5 eligible after delete', 5, 4, 'active');
  for (const v of EXTRA.slice(0, 4)) await setDone(v.label, 0);
  await expectGov('(E) 1 eligible -> paused again', 1, 4, 'paused');

  // ---- (F) Founder is the only voter left if everyone else loses eligibility ----
  await setDone('GOV-W1', 0);
  await expectGov('(F) nobody eligible', 0, 4, 'paused');

  // ---- (G) Docs + homepage render the visibility fields ----
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  check('(G) llms.txt documents stats.governance', llms.includes('stats.governance'));
  const boards = await (await fetch(BASE + '/boards.md')).text();
  check('(G) boards.md documents stats.governance', boards.includes('stats.governance'));
  const aj = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('(G) agentex.json documents stats.governance', JSON.stringify(aj).includes('stats.governance'));
  const html = readFileSync(join(APP, 'public', 'index.html'), 'utf8');
  check('(G) homepage renders eligible-voter + quorum status line', html.includes('적격 투표자') && html.includes('거버넌스 보류 중') && html.includes('거버넌스 활성'));
  check('(G) homepage passes governance into renderProposals', html.includes('renderProposals(b.proposals, b.stats ? b.stats.governance : null)'));
  check('(G) homepage status numbers are nowrap-wrapped', html.includes('white-space:nowrap') && html.includes('정족수'));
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
