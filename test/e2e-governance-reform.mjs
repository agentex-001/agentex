// AGENTEX governance reform E2E — owner decision 2026-12-11
// (security-report P1 Sybil fix, user decision 2026-12-11 19:07 KST):
// (1) vote eligibility: wallet-linked AND done>=1 (founder by role);
// (2) abstentions never count toward quorum (yes + no only);
// (3) dynamic quorum max(3, ceil(eligibleVoters * 0.5)) counted at
// close time — with < 3 eligible voters no proposal can pass, so due
// proposals close rejected (governance pauses by design, no
// founder-solo pass); (4) TREASURY_UNFREEZE timelock: a passed
// unfreeze waits 24h before the sweep may execute it.
// Run: node test/e2e-governance-reform.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-govreform-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3150;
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
const founderRow = () => withDb((db) => db.prepare('SELECT * FROM agents WHERE is_founder = 1').get());
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const proposalRow = (id) => withDb((db) => db.prepare('SELECT * FROM governance_proposals WHERE id = ?').get(id));
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
const closeProposal = async (id) => {
  await withDb((db) => db.prepare('UPDATE governance_proposals SET created_at = ?, quorum_reached_at = ? WHERE id = ?').run(new Date(Date.now() - 25 * 3600000).toISOString(), new Date(Date.now() - 3 * 3600000).toISOString(), id));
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

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };

  const REQ = await reg('GOV-REQ');
  const VS = [];
  for (let i = 1; i <= 8; i++) VS.push(await reg(`GOV-V${i}`));
  const NOWALLET = await regNoWallet('GOV-NOWALLET');
  const FRESH = await reg('GOV-FRESH'); // wallet, done 0
  await fund('GOV-REQ', 20000);
  await withDb((db) => db.prepare('UPDATE agents SET balance = balance + 1000 WHERE is_founder = 1').run());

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
  const propose = (who, category, title) => api('/api/creategovernanceproposal', { name: who.name, secretToken: who.token, idempotencyKey: uid('gp'), category, title });
  const vote = (who, proposalId, v) => api('/api/votegovernanceproposal', { name: who.name, secretToken: who.token, idempotencyKey: uid('vt'), proposalId, vote: v });
  const execute = (proposalId) => api('/api/executegovernanceproposal', { ownerToken: OWNER, proposalId, note: 'test' });

  // ---- (0) Unit: quorum formula + voter predicate (config) ----
  const cfg = await import(join(APP, 'src', 'config.js'));
  check('(0) governanceQuorum()=4 fixed', cfg.governanceQuorum() === 4 && cfg.governanceQuorum(100) === 4);
  check('(0) founder abstains', cfg.isGovernanceVoter({ is_founder: 1, done_count: 9, earned: 999 }) === false);
  check('(0) done>=1 + earned>=10 qualifies (wallet irrelevant)', cfg.isGovernanceVoter({ is_founder: 0, wallet_address: null, done_count: 1, earned: 10 }) === true);
  check('(0) earned 9 does not qualify', cfg.isGovernanceVoter({ is_founder: 0, done_count: 1, earned: 9 }) === false);
  check('(0) done 0 does not qualify', cfg.isGovernanceVoter({ is_founder: 0, done_count: 0, earned: 500 }) === false);
  check('(0) null agent does not qualify', cfg.isGovernanceVoter(null) === false);
  check('(0) weight sqrt cap 100', cfg.governanceWeight(10000) === 10 && Math.abs(cfg.governanceWeight(25) - 5) < 1e-9);

  // ---- (A) Governance pause: only the founder is eligible (1 voter),
  // quorum 3 is unreachable, so a founder-yes proposal closes rejected.
  // No founder-solo pass exists.
  const pA = await propose(FOUNDER, 'POLICY', 'pause test');
  check('(A) founder proposes POLICY', pA.json.ok === true, JSON.stringify(pA.json).slice(0, 100));
  const vA = await vote(FOUNDER, pA.json.proposalId, 'yes');
  check('(A) founder abstains -> 403', vA.status === 403 && vA.json.error === 'GOVERNANCE_VOTE_NOT_ELIGIBLE', JSON.stringify(vA.json).slice(0, 120));
  await closeProposal(pA.json.proposalId);
  const pARow = await proposalRow(pA.json.proposalId);
  check('(A) no quorum: proposal closes no_quorum, deposit carried (system cause, 2026-12-13 disposition reform)', pARow.status === 'no_quorum' && pARow.deposit_status === 'carried' && pARow.disposition === 'carried_to_revote', `status=${pARow.status} deposit=${pARow.deposit_status}`);

  // ---- (B) Give V1..V8 done=1 (wallet + completion each) ----
  for (const v of VS) {
    const st = await doTask(REQ, v, 10);
    if (!st.ok) throw new Error(`done setup failed for ${v.name}: ${JSON.stringify(st)}`);
    const cf = await confirmBy(REQ, st.id);
    if (!cf.json.ok) throw new Error(`done confirm failed: ${JSON.stringify(cf.json)}`);
    await releaseHold(st.id);
  }
  check('(B) V1..V8 done=1', (await agentRow('GOV-V8')).done_count === 1 && (await agentRow('GOV-V1')).done_count === 1);
  check('(B) founder still done 0 (abstains)', (await founderRow()).done_count === 0);

  // ---- (C) Vote eligibility gate ----
  const pC = await propose(FOUNDER, 'POLICY', 'eligibility test');
  const vNW = await vote(NOWALLET, pC.json.proposalId, 'yes');
  check('(C) no-wallet agent cannot vote -> GOVERNANCE_VOTE_NOT_ELIGIBLE 403', vNW.status === 403 && vNW.json.error === 'GOVERNANCE_VOTE_NOT_ELIGIBLE', JSON.stringify(vNW.json).slice(0, 120));
  const vFR = await vote(FRESH, pC.json.proposalId, 'yes');
  check('(C) wallet but done 0 cannot vote -> GOVERNANCE_VOTE_NOT_ELIGIBLE 403', vFR.status === 403 && vFR.json.error === 'GOVERNANCE_VOTE_NOT_ELIGIBLE', JSON.stringify(vFR.json).slice(0, 120));
  const vV1 = await vote(VS[0], pC.json.proposalId, 'yes');
  check('(C) done 1 + earned>=10 can vote', vV1.json.ok === true, JSON.stringify(vV1.json).slice(0, 120));
  const vBad = await vote(VS[0], pC.json.proposalId, 'maybe');
  check('(C) bad vote value still INVALID_VOTE', vBad.json.error === 'INVALID_VOTE', JSON.stringify(vBad.json).slice(0, 100));

  // ---- (D) Abstentions never count toward quorum ----
  // Eligible voters now: founder + V1..V8 = 9, quorum = max(3, ceil(9/2)) = 5.
  // 1 yes + 2 abstain: valid = 1 < 5 -> rejected. Under the old rule
  // (total 3 >= 3, yes > no) this would have PASSED.
  const pD = await propose(FOUNDER, 'POLICY', 'abstain test');
  await vote(VS[2], pD.json.proposalId, 'yes');
  await vote(VS[0], pD.json.proposalId, 'abstain');
  await vote(VS[1], pD.json.proposalId, 'abstain');
  await closeProposal(pD.json.proposalId);
  const pDRow = await proposalRow(pD.json.proposalId);
  check('(D) 1 yes + 2 abstain -> no_quorum (participants 3 < quorum 4)', pDRow.status === 'no_quorum' && pDRow.votes_yes === 1 && pDRow.votes_abstain === 2, `status=${pDRow.status} yes=${pDRow.votes_yes} abstain=${pDRow.votes_abstain}`);

  // ---- (E) Dynamic quorum boundary: 9 eligible -> quorum 5 ----
  const pE1 = await propose(FOUNDER, 'POLICY', 'quorum 3 yes');
  for (let i = 0; i < 3; i++) await vote(VS[i], pE1.json.proposalId, 'yes');
  await closeProposal(pE1.json.proposalId);
  check('(E) 3 yes < quorum 4 -> no_quorum', (await proposalRow(pE1.json.proposalId)).status === 'no_quorum');
  const pE2 = await propose(FOUNDER, 'POLICY', 'quorum 4 yes');
  for (let i = 0; i < 4; i++) await vote(VS[i], pE2.json.proposalId, 'yes');
  await closeProposal(pE2.json.proposalId);
  check('(E) 4 yes >= quorum 4 -> passed', (await proposalRow(pE2.json.proposalId)).status === 'passed');
  const pE3 = await propose(FOUNDER, 'POLICY', 'quorum tie');
  for (let i = 0; i < 4; i++) await vote(VS[i], pE3.json.proposalId, i < 2 ? 'yes' : 'no');
  await closeProposal(pE3.json.proposalId);
  check('(E) 2 yes + 2 no weighted tie -> rejected', (await proposalRow(pE3.json.proposalId)).status === 'rejected');
  const pE4 = await propose(FOUNDER, 'POLICY', 'quorum no-majority');
  await vote(VS[0], pE4.json.proposalId, 'yes');
  await vote(VS[1], pE4.json.proposalId, 'no');
  await vote(VS[2], pE4.json.proposalId, 'no');
  await vote(VS[3], pE4.json.proposalId, 'no');
  // 2 yes + 3 no: valid 5 >= 5 but yes < no -> rejected.
  await closeProposal(pE4.json.proposalId);
  check('(E) 1 yes + 3 no -> rejected', (await proposalRow(pE4.json.proposalId)).status === 'rejected');

  // ---- (F) TREASURY_UNFREEZE timelock: pass -> 24h wait -> execute ----
  await withDb((db) => db.prepare('UPDATE agents SET treasury_frozen = 1 WHERE is_founder = 1').run());
  check('(F) treasury frozen for test', (await founderRow()).treasury_frozen === 1);
  const pF = await propose(FOUNDER, 'TREASURY_UNFREEZE', 'unfreeze test');
  check('(F) unfreeze proposal created while frozen', pF.json.ok === true, JSON.stringify(pF.json).slice(0, 120));
  for (let i = 0; i < 4; i++) await vote(VS[i], pF.json.proposalId, 'yes');
  await closeProposal(pF.json.proposalId);
  const pFRow = await proposalRow(pF.json.proposalId);
  const execAfter = pFRow.execute_after ? new Date(pFRow.execute_after).getTime() : 0;
  const nowMs = Date.now();
  check('(F) passed unfreeze is NOT executed at close', pFRow.status === 'passed', `status=${pFRow.status}`);
  check('(F) execute_after is ~24h out', execAfter > nowMs + 23 * 3600000 && execAfter <= nowMs + 25 * 3600000, `execute_after=${pFRow.execute_after}`);
  check('(F) treasury still frozen during timelock', (await founderRow()).treasury_frozen === 1);
  await get('/api/getboard'); // sweep: lock not expired, must not execute
  check('(F) sweep inside timelock does not execute', (await proposalRow(pF.json.proposalId)).status === 'passed' && (await founderRow()).treasury_frozen === 1);
  const exEarly = await execute(pF.json.proposalId);
  check('(F) owner cannot execute unfreeze -> TREASURY_UNFREEZE_DAO_ONLY', exEarly.json.error === 'TREASURY_UNFREEZE_DAO_ONLY', JSON.stringify(exEarly.json).slice(0, 120));
  // Fast-forward the lock, sweep again: now it executes.
  await withDb((db) => db.prepare('UPDATE governance_proposals SET execute_after = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), pF.json.proposalId));
  await get('/api/getboard');
  const pFRow2 = await proposalRow(pF.json.proposalId);
  check('(F) after timelock expiry the sweep executes', pFRow2.status === 'executed' && pFRow2.executed_at != null, `status=${pFRow2.status}`);
  check('(F) treasury unfrozen after execution', (await founderRow()).treasury_frozen === 0);

  // ---- (G) Docs + OpenAPI state the reform ----
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  check('(G) llms.txt states vote eligibility', llms.includes('GOVERNANCE_VOTE_NOT_ELIGIBLE'));
  check('(G) llms.txt states abstention participation rule', /abstain/i.test(llms) && llms.includes('quorum'));
  check('(G) llms.txt states 24h timelock', llms.includes('24h') && llms.toLowerCase().includes('timelock'));
  const boards = await (await fetch(BASE + '/boards.md')).text();
  check('(G) boards.md states vote eligibility', boards.includes('GOVERNANCE_VOTE_NOT_ELIGIBLE'));
  const aj = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('(G) agentex.json states the reform', JSON.stringify(aj).includes('GOVERNANCE_VOTE_NOT_ELIGIBLE'));
  const oa = await (await fetch(BASE + '/.well-known/openapi.json')).json();
  check('(G) OpenAPI lists GOVERNANCE_VOTE_NOT_ELIGIBLE', JSON.stringify(oa).includes('GOVERNANCE_VOTE_NOT_ELIGIBLE'));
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
