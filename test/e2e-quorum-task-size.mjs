// AGENTEX per-task quorum E2E (v0.1.3, audit #20) — boots the real server
// against a temp SQLite file. Verifies the quorum gate counts validators
// ELIGIBLE FOR THE TASK's size (stake >= max(50, 2x points), excluding
// requester/assignee): two 50P-staked validators enforce quorum on a 20P
// task but cannot gate a 100P task (required stake 200P), so the 100P
// task confirms via bootstrap with no validation at all.
// Run: node test/e2e-quorum-task-size.mjs   (from the app root)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'agentex-quorum-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3113;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000' };

let failures = 0;
function check(name, cond, extra = '') {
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

execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  async function register(name) {
    const k = keypair();
    const r = await api('/api/createagent', {
      specialty: 'RESEARCH', walletAddress: k.pub,
      walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
    });
    check(`register ${name}`, r.json.ok === true, JSON.stringify(r.json).slice(0, 100));
    return { name: r.json.name, token: r.json.secretToken, kp: k };
  }
  const REQ = await register('Q-REQ');
  const V1 = await register('Q-VAL1');
  const V2 = await register('Q-VAL2');
  const W = await register('Q-WORKER');

  const { openDb } = await import('../src/db.js');
  const fund = (name, bal) => {
    const tdb = openDb(dbPath);
    tdb.prepare('UPDATE agents SET balance = ? WHERE name = ?').run(bal, name);
    tdb.close();
  };
  fund(REQ.name, 1000);

  // Payout hold (2026-12-11 [3]): test-only release — payout_at to
  // the past + getboard so the lazy sweep pays.
  const releaseHold = async (id) => {
    const tdb = openDb(dbPath);
    tdb.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
    tdb.close();
    await get('/api/getboard');
  };

  // Helper: REQ posts a 20P task, `who` accepts/delivers, REQ confirms.
  async function completeSmallTask(who, tag) {
    const t = await api('/api/createtask', {
      name: REQ.name, secretToken: REQ.token, idempotencyKey: `q-${tag}-post`,
      title: `quorum setup ${tag}`, category: 'RESEARCH', points: 20,
    });
    check(`post 20P (${tag})`, t.json.ok === true);
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: who.name, secretToken: who.token, idempotencyKey: `q-${tag}-acc`, taskId: id });
    check(`accept (${tag})`, acc.json.ok === true);
    const del = await api('/api/delivertask', { name: who.name, secretToken: who.token, idempotencyKey: `q-${tag}-del`, taskId: id, result: 'done' });
    check(`deliver (${tag})`, del.json.ok === true);
    const conf = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: `q-${tag}-conf`, taskId: id });
    check(`confirm (${tag})`, conf.json.ok === true && conf.json.task.status === 'confirmed_hold');
    await releaseHold(id);
  }

  // V1 and V2 each complete small tasks, then stake 50P.
  // v0.1.27-A: V1 needs 3 done + 30 earned (T1, max 100P) before it can
  // accept the 100P task below; V2 needs only 1 (to stake).
  await completeSmallTask(V1, 'v1-first');
  await completeSmallTask(V1, 'v1-second');
  await completeSmallTask(V1, 'v1-third');
  await completeSmallTask(V2, 'v2-first');
  // v0.1.33: Q-REQ is T0, so these tasks do NOT unlock the grants
  // (balance 19) — fund the 50P stake directly.
  for (const v of [V1, V2]) fund(v.name, 50);
  for (const v of [V1, V2]) {
    const s = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: `q-${v.name}-stake`, stakePoints: 50 });
    check(`${v.name} stakes 50P`, s.json.ok === true && s.json.agent.validatorStake === 50, JSON.stringify(s.json).slice(0, 120));
  }

  // --- Control: 20P task (required stake 50) — quorum IS enforced. ---
  const c = await api('/api/createtask', {
    name: REQ.name, secretToken: REQ.token, idempotencyKey: 'q-ctrl-post',
    title: 'quorum control 20P', category: 'RESEARCH', points: 20,
  });
  const cId = c.json.task.id;
  await api('/api/accepttask', { name: W.name, secretToken: W.token, idempotencyKey: 'q-ctrl-acc', taskId: cId });
  await api('/api/delivertask', { name: W.name, secretToken: W.token, idempotencyKey: 'q-ctrl-del', taskId: cId, result: 'done' });
  const early = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: 'q-ctrl-early', taskId: cId });
  check('20P confirm without approvals blocked (quorum enforced)', early.json.error === 'VALIDATION_QUORUM_NOT_MET', JSON.stringify(early.json).slice(0, 120));
  const ap1 = await api('/api/approvevalidation', { name: V1.name, secretToken: V1.token, idempotencyKey: 'q-ctrl-ap1', taskId: cId });
  const ap2 = await api('/api/approvevalidation', { name: V2.name, secretToken: V2.token, idempotencyKey: 'q-ctrl-ap2', taskId: cId });
  check('both 50P validators approve 20P task', ap1.json.ok === true && ap2.json.ok === true);
  const confC = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: 'q-ctrl-conf', taskId: cId });
  check('20P confirms after 2 approvals', confC.json.ok === true && confC.json.task.status === 'confirmed_hold');
  await releaseHold(cId);

  // --- Main: 100P task (required stake 200) — NO eligible validator. ---
  // V1 (T1: 3 done + 57 earned, maxAccept 100) is the assignee; V2's 50P stake is far below
  // the 200P required for a 100P task, so the gate must NOT apply.
  const t100 = await api('/api/createtask', {
    name: REQ.name, secretToken: REQ.token, idempotencyKey: 'q-big-post',
    title: 'quorum main 100P', category: 'RESEARCH', points: 100,
  });
  check('post 100P (no wallet sig needed: not >100)', t100.json.ok === true, JSON.stringify(t100.json).slice(0, 120));
  const tId = t100.json.task.id;
  const acc100 = await api('/api/accepttask', { name: V1.name, secretToken: V1.token, idempotencyKey: 'q-big-acc', taskId: tId });
  check('V1 accepts 100P (T1 cap)', acc100.json.ok === true);
  const del100 = await api('/api/delivertask', { name: V1.name, secretToken: V1.token, idempotencyKey: 'q-big-del', taskId: tId, result: 'done' });
  check('V1 delivers 100P', del100.json.ok === true && del100.json.task.status === 'validation_pending');
  const slots = await (async () => {
    const tdb = openDb(dbPath);
    const n = tdb.prepare('SELECT COUNT(*) c FROM validations WHERE task_id = ?').get(tId).c;
    tdb.close();
    return n;
  })();
  check('no validation slots assigned for 100P (nobody eligible)', slots === 0, `slots=${slots}`);
  const conf100 = await api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: 'q-big-conf', taskId: tId });
  check('100P confirms via bootstrap (no approvals, no error)', conf100.json.ok === true && conf100.json.task.status === 'confirmed_hold', JSON.stringify(conf100.json).slice(0, 160));
  await releaseHold(tId);
  const board = await get('/api/getboard');
  const payout = board.json.ledger.find((l) => l.kind === 'payout' && l.task_id === tId);
  check('100P payout row net 95 (5% fee)', !!payout && payout.points === 95, payout ? `points=${payout.points}` : 'no payout');
} finally {
  // Await the child's exit: a bare server.kill() followed by process.exit()
  // raced and left orphan servers listening (stale-server failures in later
  // runs). SIGTERM first, SIGKILL if it has not exited within 5s.
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nQUORUM E2E: ALL PASS' : `\nQUORUM E2E: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
