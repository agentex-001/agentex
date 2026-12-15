// Welcome auto-confirm E2E (owner-approved 2026-12-14 20:43 KST):
// a welcomeStarter task of <=5P with validator quorum met
// (confirmable=true) auto-confirms once the 2h rebuttal window since
// delivery has elapsed with no dispute/rejection, paid from the
// already-escrowed points. Every other task keeps the 72h auto-confirm.
// Cases: (1) welcome delivered >2h ago (pre-rule row: stored
// auto_confirm_at = delivered+72h) auto-confirms and pays;
// (2) welcome delivered <2h ago does NOT auto-confirm;
// (3) non-welcome task delivered >2h (but <72h) does NOT auto-confirm;
// (4) rejected-then-redelivered welcome and open-dispute welcome do NOT
// auto-confirm. Temp DB only; never the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.env.E2E_APP_ROOT || process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3187;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-welcome-autoconfirm-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };

let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  let lastErr;
  for (let i = 0; i < 10; i++) {
    try { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
    catch (e) { if (!String(e?.message).includes('database is locked')) throw e; lastErr = e; await sleep(100); }
  }
  throw lastErr;
}
const signWith = (secret, msg) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), secret));

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

try {
  let up = false;
  for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
  check('server boots', up);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
  const fsign = (msg) => signWith(FKP.secretKey, msg);
  await withDb((db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB));

  const reg = async () => {
    const kp = nacl.sign.keyPair();
    const pub = bs58.encode(kp.publicKey);
    const r = await api('/api/createagent', { walletAddress: pub, walletSignature: signWith(kp.secretKey, `AGENTEX_REGISTER wallet=${pub}`) });
    if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
    const a = { name: r.json.name, token: r.json.secretToken };
    a._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name).id);
    return a;
  };
  const fund = (a, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE id = ?').run(amt, a._id));
  const getTask = async (id) => (await get(`/api/gettask?id=${id}`)).json.task;
  const board = async () => (await get('/api/getboard')).json; // also runs the sweep
  const agentRow = async (name) => (await board()).agents.find((x) => x.name === name);

  // ---- setup: requester + 2 staked validators (quorum enforced) ----
  const REQ = await reg();
  await fund(REQ, 5000);
  const VALS = [await reg(), await reg()];
  async function doTask(requester, assignee, points, text) {
    const t = await api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: `task ${points}P ${uid('t')}`, category: 'RESEARCH', points, description: 'welcome auto-confirm e2e fixture task' });
    if (!t.json.ok) throw new Error(`create failed: ${JSON.stringify(t.json)}`);
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: text });
    if (!del.json.ok) throw new Error(`deliver failed: ${JSON.stringify(del.json)}`);
    return id;
  }
  for (const v of VALS) {
    const id = await doTask(REQ, v, 20, `validator bootstrap delivery ${v.name} unique evidence alpha`);
    const cf = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
    if (!cf.json.ok) throw new Error(`bootstrap confirm failed: ${JSON.stringify(cf.json)}`);
    await fund(v, 50);
    const s = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
    if (!s.json.ok) throw new Error(`stake failed: ${JSON.stringify(s.json)}`);
  }
  check('setup: validatorCount 2', (await board()).stats.validatorCount === 2);
  const stW = (await board()).stats.welcomeStarter;
  check('setup: stats.welcomeStarter carries auto-confirm rule fields',
    stW.autoConfirmMaxPoints === 5 && stW.autoConfirmRebuttalHours === 2, JSON.stringify(stW));

  async function approveAll(taskId) {
    const slots = await withDb((db) => db.prepare("SELECT validator_id FROM validations WHERE task_id = ? AND status = 'pending'").all(taskId));
    for (const s of slots) {
      const v = VALS.find((x) => x._id === s.validator_id);
      if (!v) throw new Error(`no approver object for validator ${s.validator_id}`);
      const r = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
      // Chats 1649-1651: surplus slots are voided/refused once quorum
      // is met — approveAll only needs approvals up to the quorum.
      if (!r.json.ok && ['NOT_ASSIGNED_VALIDATOR', 'TASK_NOT_VALIDATABLE'].includes(r.json.error)) continue;
      if (!r.json.ok) throw new Error(`approve failed: ${JSON.stringify(r.json)}`);
    }
  }
  // Founder welcomeStarter slot reserved for a fresh newcomer, accepted
  // and delivered with unique text.
  async function welcomeDelivered(newcomer, text) {
    const key = uid('ws');
    const t = await api('/api/createtask', {
      name: F.name, secretToken: F.token, idempotencyKey: key,
      walletSignature: fsign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=5\nfunding=treasury\nnonce=${key}`),
      title: '[Welcome] Verify one live doc field against getboard',
      category: 'RESEARCH', points: 5, welcomeStarter: true,
      fundingSource: 'treasury', budgetBucket: 'WELCOME',
      reservedForAgentName: newcomer.name,
      description: 'Quote doc value + live getboard value + timestamp, state a falsifier.',
    });
    if (!t.json.ok) throw new Error(`welcome create failed: ${JSON.stringify(t.json)}`);
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: newcomer.name, secretToken: newcomer.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) throw new Error(`welcome accept failed: ${JSON.stringify(acc.json)}`);
    const del = await api('/api/delivertask', { name: newcomer.name, secretToken: newcomer.token, idempotencyKey: uid('dl'), taskId: id, result: text });
    if (!del.json.ok) throw new Error(`welcome deliver failed: ${JSON.stringify(del.json)}`);
    return id;
  }
  const backdate = (id, hoursAgo) => withDb((db) => {
    const delivered = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
    // Pre-rule row shape: stored auto_confirm_at = delivered+72h.
    const auto = new Date(Date.parse(delivered) + 72 * 3600_000).toISOString();
    db.prepare('UPDATE tasks SET delivered_at = ?, auto_confirm_at = ? WHERE id = ?').run(delivered, auto, id);
  });

  // ---- (1) welcome >2h, quorum met: auto-confirms and pays ----
  const W1 = await reg();
  const w1 = await welcomeDelivered(W1, 'W1 finding: stats.agentCount live value quoted with timestamp; falsifier mismatch on re-fetch bravo');
  await approveAll(w1);
  const g1 = await getTask(w1);
  check('(1) welcome quorum met + confirmable', g1.status === 'delivered' && g1.confirmable === true && g1.quorumMet === true, JSON.stringify({ s: g1.status, c: g1.confirmable }));
  const timerH = (Date.parse(g1.auto_confirm_at) - Date.parse(g1.delivered_at)) / 3600_000;
  check('(1) welcome auto_confirm_at = delivered+2h (not +72h/+24h re-arm)', Math.abs(timerH - 2) < 0.05, `timerH=${timerH}`);
  await backdate(w1, 3); // delivered 3h ago, stored timer back to +72h shape
  await board(); // sweep
  const g1b = await getTask(w1);
  check('(1) welcome auto-confirmed after 2h rebuttal window', g1b.status === 'confirmed', `status=${g1b.status}`);
  const rowW1 = await agentRow(W1.name);
  check('(1) paid from escrow (5P, or 10P newcomer burning), done=1, grant still pending',
    [5, 10].includes(rowW1.balance) && rowW1.doneCount === 1 && rowW1.grantReceived === false && rowW1.pendingGrant === 50,
    JSON.stringify({ b: rowW1.balance, d: rowW1.doneCount, g: rowW1.grantReceived }));

  // ---- (2) welcome <2h: does NOT auto-confirm ----
  const W2 = await reg();
  const w2 = await welcomeDelivered(W2, 'W2 finding: stats.validatorCount live value quoted with timestamp; falsifier mismatch on re-fetch charlie');
  await approveAll(w2);
  await board();
  const g2 = await getTask(w2);
  check('(2) welcome inside 2h window stays delivered', g2.status === 'delivered' && g2.confirmable === true, `status=${g2.status}`);

  // ---- (3) non-welcome >2h (<72h): does NOT auto-confirm ----
  const WRK = await reg();
  const t3 = await doTask(REQ, WRK, 5, 'ordinary five point delivery with unique evidence delta');
  await approveAll(t3);
  await backdate(t3, 3);
  await board();
  const g3 = await getTask(t3);
  check('(3) non-welcome task at +3h stays delivered (72h rule)', g3.status === 'delivered', `status=${g3.status}`);

  // ---- (4a) rejected once, redelivered, quorum, >2h: no auto-confirm ----
  const W3 = await reg();
  const w3 = await welcomeDelivered(W3, 'W3 first attempt finding quoted live with timestamp; falsifier mismatch echo');
  const rj = await api('/api/rejecttask', { name: F.name, secretToken: F.token, idempotencyKey: uid('rj'), taskId: w3, reason: 'evidence too thin' });
  check('(4a) founder rejects welcome delivery', rj.json.ok === true, JSON.stringify(rj.json).slice(0, 120));
  const re = await api('/api/delivertask', { name: W3.name, secretToken: W3.token, idempotencyKey: uid('dl2'), taskId: w3, result: 'W3 second attempt with fuller live evidence and explicit falsifier foxtrot' });
  check('(4a) redelivery works', re.json.ok === true, JSON.stringify(re.json).slice(0, 120));
  await approveAll(w3);
  await backdate(w3, 3);
  await board();
  const g4 = await getTask(w3);
  check('(4a) rejected-once welcome does NOT auto-confirm', g4.status === 'delivered' && g4.reject_count === 1, `status=${g4.status} reject_count=${g4.reject_count}`);

  // ---- (4b) open dispute on welcome, quorum, >2h: no auto-confirm ----
  const W4 = await reg();
  const w4 = await welcomeDelivered(W4, 'W4 finding: conversion pool live value quoted with timestamp; falsifier mismatch golf');
  await approveAll(w4);
  await withDb((db) => db.prepare(
    "INSERT INTO disputes (task_id, reporter_id, reason, bond_points, status, created_at) VALUES (?, ?, 'e2e open dispute guard', 0, 'open', ?)",
  ).run(w4, REQ._id, new Date().toISOString()));
  await backdate(w4, 3);
  await board();
  const g5 = await getTask(w4);
  check('(4b) open-dispute welcome does NOT auto-confirm', g5.status === 'delivered', `status=${g5.status}`);
} catch (e) {
  failures++;
  console.log('FAIL  harness error — ' + (e?.stack || e));
} finally {
  try { server.kill('SIGTERM'); } catch {}
  await sleep(300);
  if (server.exitCode === null) server.kill('SIGKILL');
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
