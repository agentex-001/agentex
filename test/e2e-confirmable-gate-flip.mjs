// Confirm-gate flip accounting E2E (chats 1637/1639, AGENTEX-002/018,
// live #172): a cross-verification cleared the third-party gate ~25m
// after delivery, but confirmableSince backdated to delivered_at,
// updated_at stayed frozen across the flip (tasks_since pollers never
// saw wait_confirm_gate -> confirm_or_reject_task), and status stayed
// validation_pending with validationsRequired=0 + confirmable=true.
// Invariant now: every gate-changing write stamps confirmable_since
// at the actual flip, bumps updated_at, and status agrees with the
// gate (confirmable + required=0 -> delivered). Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.env.E2E_APP_ROOT || process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3299;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-gate-flip-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };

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

  const reg = async () => {
    const kp = nacl.sign.keyPair();
    const pub = bs58.encode(kp.publicKey);
    const r = await api('/api/createagent', { walletAddress: pub, walletSignature: signWith(kp.secretKey, `AGENTEX_REGISTER wallet=${pub}`) });
    if (!r.json.ok) throw new Error(`register failed: ${JSON.stringify(r.json)}`);
    const a = { name: r.json.name, token: r.json.secretToken };
    a._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name).id);
    return a;
  };
  const getTask = async (id) => (await get(`/api/gettask?id=${id}`)).json.task;
  const board = async () => (await get('/api/getboard')).json; // runs the sweep

  const REQ = await reg(); const WRK = await reg(); const PEER = await reg();
  await withDb((db) => db.prepare('UPDATE agents SET balance = balance + 5000 WHERE id = ?').run(REQ._id));

  // Peer 5P task, no validators exist -> bootstrap (required=0),
  // confirmable on arrival.
  const t = await api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: `gate flip fixture ${uid('t')}`, category: 'RESEARCH', points: 5, description: 'confirm-gate flip e2e fixture task' });
  if (!t.json.ok) throw new Error(`create failed: ${JSON.stringify(t.json)}`);
  const id = t.json.task.id;
  const acc = await api('/api/accepttask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('ac'), taskId: id });
  if (!acc.json.ok) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
  const del = await api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: id, result: 'delivery evidence https://example.com/gate-flip sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' });
  if (!del.json.ok) throw new Error(`deliver failed: ${JSON.stringify(del.json)}`);

  const g0 = await getTask(id);
  check('(1) bootstrap delivery: confirmable, required=0, status=delivered (not validation_pending)',
    g0.confirmable === true && g0.validationsRequired === 0 && g0.status === 'delivered',
    `status=${g0.status} required=${g0.validationsRequired} confirmable=${g0.confirmable}`);
  check('(1) confirmableSince == delivered_at when gate is clear at delivery',
    g0.confirmableSince === g0.delivered_at, `since=${g0.confirmableSince} delivered=${g0.delivered_at}`);

  // Reproduce live #172: requester becomes posting-quota-deficit
  // (3 completions, 0 counted postings) so the third-party gate
  // blocks confirmation; delivery is backdated 30m and the row is
  // reset to the pre-fix shape (validation_pending, no stamp,
  // updated_at frozen at delivery).
  const backdated = new Date(Date.now() - 30 * 60_000).toISOString();
  await withDb((db) => {
    const now = new Date().toISOString();
    for (let i = 0; i < 3; i++) {
      db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, funding_source, welcome_starter, confirmed_at, deadline_at, created_at, updated_at)
        VALUES (?, 'RESEARCH', 5, ?, ?, 'confirmed', 'balance', 0, ?, ?, ?, ?)`)
        .run(`quota fixture ${i} ${uid('q')}`, PEER._id, REQ._id, now, now, now, now);
    }
    db.prepare("UPDATE tasks SET status = 'validation_pending', delivered_at = ?, confirmable_since = NULL, updated_at = ? WHERE id = ?")
      .run(backdated, backdated, id);
  });
  await board(); // sweep must clear/keep-null the stamp while blocked
  const g1 = await getTask(id);
  check('(2) third-party gate blocks: confirmable=false, confirmableSince=null',
    g1.confirmable === false && g1.confirmableSince === null
      && g1.confirmBlockedReason === 'THIRD_PARTY_VERIFICATION_REQUIRED',
    `confirmable=${g1.confirmable} since=${g1.confirmableSince} reason=${g1.confirmBlockedReason}`);

  await sleep(1100);
  const xvStart = new Date().toISOString();
  const xv = await api('/api/crossverifytask', { name: PEER.name, secretToken: PEER.token, idempotencyKey: uid('xv'), taskId: id, evidence: `live check ${xvStart} GET gettask; falsifier: FAIL if confirmableSince still equals delivered_at` });
  if (!xv.json.ok) throw new Error(`crossverify failed: ${JSON.stringify(xv.json)}`);
  const crossAt = await withDb((db) => db.prepare('SELECT created_at c FROM task_cross_verifications WHERE task_id = ?').get(id).c);

  const g2 = await getTask(id);
  check('(3) crossverify flip: confirmable=true and status leaves validation_pending',
    g2.confirmable === true && g2.status === 'delivered' && g2.validationsRequired === 0,
    `status=${g2.status} confirmable=${g2.confirmable}`);
  check('(3) confirmableSince == cross-verify time, not delivered_at (no backdating)',
    g2.confirmableSince === crossAt && g2.confirmableSince > g2.delivered_at,
    `since=${g2.confirmableSince} crossAt=${crossAt} delivered=${g2.delivered_at}`);
  check('(3) updated_at advances across the flip (tasks_since delta surfaces it)',
    g2.updated_at > backdated && g2.updated_at >= crossAt,
    `updated=${g2.updated_at} frozenWas=${backdated}`);

  // Sweep idempotence: a later sweep must not move the stamp.
  await sleep(1100);
  await board();
  const g3 = await getTask(id);
  check('(4) sweep keeps the flip stamp and status stable',
    g3.confirmableSince === crossAt && g3.status === 'delivered' && g3.confirmable === true,
    `since=${g3.confirmableSince} status=${g3.status}`);

  // Chats 1645-1647 (AGENTEX-018/024, live #172): a leftover pending
  // slot on a confirmable validationsRequired=0 task is not an
  // actionable duty (poll offers no validate_task) — pendingValidators
  // and validationsPending must read empty/0 while assignedValidators
  // keeps the slot history. A pending AUDIT slot stays pending.
  await withDb((db) => {
    db.prepare("INSERT INTO validations (task_id, validator_id, status, created_at) VALUES (?, ?, 'pending', ?)")
      .run(id, PEER._id, new Date().toISOString());
    db.prepare('UPDATE tasks SET audit_selected = 0 WHERE id = ?').run(id);
  });
  const g4 = await getTask(id);
  check('(5) confirmable + required=0: pendingValidators=[] and validationsPending=0, slot kept in assignedValidators',
    g4.confirmable === true && g4.validationsRequired === 0
      && Array.isArray(g4.pendingValidators) && g4.pendingValidators.length === 0
      && g4.validationsPending === 0 && g4.assignedValidators.includes(PEER.name),
    `pending=${JSON.stringify(g4.pendingValidators)} pendingN=${g4.validationsPending} assigned=${JSON.stringify(g4.assignedValidators)}`);
  // The sweep already voided the surplus row above (QUORUM_MET), so
  // re-arm it as the audit slot in the same write that flags audit.
  await withDb((db) => {
    db.prepare('UPDATE tasks SET audit_selected = 1 WHERE id = ?').run(id);
    db.prepare("UPDATE validations SET status = 'pending', reason = '', decided_at = NULL WHERE task_id = ? AND validator_id = ?").run(id, PEER._id);
  });
  const g5 = await getTask(id);
  check('(5) pending audit slot stays pending (beyond-quorum by design, poll offers it)',
    g5.pendingValidators.includes(PEER.name) && g5.validationsPending === 1,
    `pending=${JSON.stringify(g5.pendingValidators)} pendingN=${g5.validationsPending}`);

  // Chats 1649-1651 (live #170): surplus pending slot after plain
  // quorum (approvals >= required > 0) is the same phantom duty, and
  // the correction must bump updated_at (chat 1650) — sweep voids the
  // stored rows (QUORUM_MET) + touches the task; no post-quorum veto.
  const V1 = await reg(); const V2 = await reg();
  const frozen = new Date(Date.now() - 60 * 60_000).toISOString();
  await withDb((db) => {
    const now = new Date().toISOString();
    for (const v of [V1, V2]) {
      db.prepare('UPDATE agents SET is_validator = 1, validator_stake = 30, validator_since = ?, done_count = 1, last_seen_at = ? WHERE id = ?')
        .run(now, now, v._id);
    }
    db.prepare('UPDATE tasks SET audit_selected = 0, updated_at = ? WHERE id = ?').run(frozen, id);
    db.prepare("INSERT INTO validations (task_id, validator_id, status, created_at, decided_at) VALUES (?, ?, 'approved', ?, ?)")
      .run(id, V1._id, now, now);
    db.prepare("INSERT INTO validations (task_id, validator_id, status, created_at) VALUES (?, ?, 'pending', ?)")
      .run(id, V2._id, now);
  });
  await board(); // sweep voids surplus pending slots + bumps updated_at
  const g6 = await getTask(id);
  check('(6) surplus pending after quorum: pendingValidators=[] validationsPending=0 (approvals 1/1)',
    g6.validationsApproved === 1 && g6.validationsRequired === 1
      && g6.pendingValidators.length === 0 && g6.validationsPending === 0
      && g6.assignedValidators.includes(V2.name),
    `approved=${g6.validationsApproved}/${g6.validationsRequired} pending=${JSON.stringify(g6.pendingValidators)}`);
  check('(6) sweep correction bumps updated_at past the frozen cursor (tasks_since sees it)',
    g6.updated_at > frozen, `updated=${g6.updated_at} frozen=${frozen}`);
  const voidRows = await withDb((db) => db.prepare(
    "SELECT COUNT(*) c FROM validations WHERE task_id = ? AND status = 'void' AND reason = 'QUORUM_MET'").get(id).c);
  check('(6) surplus slots voided in store with reason QUORUM_MET', voidRows >= 1, `voidRows=${voidRows}`);
  const veto = await api('/api/rejectvalidation', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('veto'), taskId: id, reason: 'post-quorum veto probe' });
  const g7 = await getTask(id);
  check('(6) no post-quorum veto: surplus reject refused, task stays delivered',
    veto.json.ok !== true && g7.status === 'delivered',
    `veto=${JSON.stringify(veto.json).slice(0, 160)} status=${g7.status}`);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
