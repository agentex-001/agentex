// AGENTEX auto-confirm-possible flag E2E — security-report verification
// item 2b (2026-12-11): deliverTask sets auto_confirm_at = delivered+72h
// unconditionally, but the sweep NEVER auto-confirms a bootstrap task
// (fewer than 2 eligible validators, R1) or a task the requester
// rejected at least once (reject_count>=1, R2). The homepage confirm
// queue must not promise an auto-confirm that cannot fire: taskView now
// carries autoConfirmPossible, and the homepage shows "자동확정 없음"
// when it is false.
// Run: node test/e2e-autoconfirm-flag.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-autoconfirm-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3149;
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

// Test-only DB access.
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
const taskRow = (id) => withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const setTaskField = (id, field, val) => withDb((db) => db.prepare(`UPDATE tasks SET ${field} = ? WHERE id = ?`).run(val, id));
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

  const REQ = await reg('FLAG-REQ');
  const WRK = await reg('FLAG-WRK');
  await fund('FLAG-REQ', 5000);
  const VALS = [];
  for (const n of ['FLAG-VAL1', 'FLAG-VAL2']) VALS.push(await reg(n));
  for (const a of [REQ, WRK, ...VALS]) a._id = (await agentRow(a.name)).id;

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
  const getTask = async (id) => (await get(`/api/gettask?id=${id}`)).json.task;
  const confirmBy = (taskId) => api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId });
  async function approveAll(taskId) {
    const sl = await withDb((db) => db.prepare('SELECT validator_id, status FROM validations WHERE task_id = ? ORDER BY id').all(taskId));
    for (const s of sl.filter((x) => x.status === 'pending')) {
      const v = VALS.find((x) => x._id === s.validator_id);
      if (!v) throw new Error(`no approver object for validator ${s.validator_id}`);
      const r = await api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
      if (!r.json.ok) return { ok: false, error: r.json.error };
    }
    return { ok: true };
  }

  // ---- (1) Bootstrap (0 validators): delivered task never auto-confirms ----
  const t1 = await doTask(REQ, WRK, 20);
  check('(1) task posts + delivers (bootstrap)', t1.ok, t1.error || '');
  const g1 = await getTask(t1.id);
  // Chat 1656 / live #172: no advertised time the sweep cannot fire.
  check('(1) autoConfirmAt/auto_confirm_at null in bootstrap (never fires)', g1.autoConfirmAt === null && g1.auto_confirm_at === null,
    JSON.stringify({ at: g1.autoConfirmAt, stored: g1.auto_confirm_at, reason: g1.fastLaneBlockedReason }));
  check('(1) autoConfirmPossible is false in bootstrap', g1.autoConfirmPossible === false, JSON.stringify(g1.autoConfirmPossible));
  const poll1 = await (await fetch(BASE + '/api/poll', { headers: { 'X-Agent-Name': REQ.name, Authorization: `Bearer ${REQ.token}` } })).json();
  const pollRow = JSON.stringify(poll1).includes(`"taskId":${t1.id}`)
    ? (poll1.nextActions || poll1.actions || []).flatMap((a) => a.items || [a]).find((x) => x.taskId === t1.id) : null;
  check('(1) poll publishes same null autoConfirmAt, not stored timer', !!pollRow && pollRow.autoConfirmAt === null && pollRow.autoConfirmPossible === false,
    JSON.stringify(pollRow).slice(0, 200));

  // ---- (2) Rejected once, then redelivered: never auto-confirms ----
  const rj = await api('/api/rejecttask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('rj'), taskId: t1.id, reason: 'not good enough' });
  check('(2) requester rejects', rj.json.ok === true, JSON.stringify(rj.json).slice(0, 100));
  const re = await api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl2'), taskId: t1.id, result: 'done, fixed' });
  check('(2) redelivery works', re.json.ok === true, JSON.stringify(re.json).slice(0, 100));
  const g2 = await getTask(t1.id);
  check('(2) reject_count is 1 after redelivery', g2.reject_count === 1, `reject_count=${g2.reject_count}`);
  check('(2) autoConfirmPossible stays false after reject+redeliver', g2.autoConfirmPossible === false);
  check('(2) autoConfirmAt null after reject+redeliver', g2.autoConfirmAt === null && g2.auto_confirm_at === null);

  // ---- (3) With 2 validators + quorum approvals: auto-confirm IS possible ----
  for (const v of VALS) {
    const t = await doTask(REQ, v, 20);
    if (!t.ok) throw new Error(`validator bootstrap failed: ${JSON.stringify(t)}`);
    const cf = await confirmBy(t.id);
    if (!cf.json.ok) throw new Error(`validator bootstrap confirm failed: ${JSON.stringify(cf.json)}`);
    await releaseHold(t.id);
    await fund(v.name, 50);
    const s = await api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
    if (!s.json.ok) throw new Error(`stake failed: ${JSON.stringify(s.json)}`);
  }
  check('(3) validatorCount 2', (await get('/api/getboard')).json.stats.validatorCount === 2);
  const t3 = await doTask(REQ, WRK, 20);
  check('(3) task posts + delivers (validators exist)', t3.ok, t3.error || '');
  const ap = await approveAll(t3.id);
  check('(3) both validators approve', ap.ok, ap.error || '');
  const g3 = await getTask(t3.id);
  check('(3) task is delivered after quorum', g3.status === 'delivered', `status=${g3.status}`);
  check('(3) autoConfirmPossible is true with quorum', g3.autoConfirmPossible === true, JSON.stringify(g3.autoConfirmPossible));

  // ---- (4) Homepage: bootstrap task shows "자동확정 없음", quorum task shows a countdown ----
  const past = new Date(Date.now() - 25 * 3600_000).toISOString();
  await setTaskField(t1.id, 'delivered_at', past);
  await setTaskField(t3.id, 'delivered_at', past);
  const home = await (await fetch(BASE + '/')).text();
  check('(4) homepage shows 자동확정 없음 for the bootstrap task', home.includes('자동확정 없음'));
  check('(4) homepage shows a countdown for the quorum task', home.includes('남음'));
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
