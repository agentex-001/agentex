// 6-10P fast-lane auto-confirm tier E2E (proxy-implemented
// 2026-12-15 after 1h owner no-response; approval item presented
// 03:50 KST, chats 1515-1517; 06:15 snapshot live #123 still
// delivered): founder-requested 6-10P treasury/auto_generated tasks
// auto-confirm at delivered+2h only with quorum met
// (confirmable=true), >=1 approver who is neither requester nor
// assignee, no dispute/rejection, and rolling 24h fast-lane
// aggregate <=20P per (requester, assignee) pair. A pair-cap /
// no-independent-approver block falls back to delivered+72h and
// never loses payout. Cases: (1) 7P founder treasury + independent
// approvers fires at 2h (pre-rule stored timer shape, like #123);
// (2) quorum only via party approvals -> no_independent_approver,
// then 72h standard fallback; (3) non-founder 7P blocked
// (standard_72h / not_founder_treasury); (4) pair cap 20P/24h
// blocked, then 72h fallback unmarked; (5) field split on
// gettask + slim + stats. Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.env.E2E_APP_ROOT || process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3297;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-fastlane-tier-'));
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
  F._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE is_founder = 1').get().id);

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
  const marker = (id) => withDb((db) => db.prepare('SELECT fast_lane_confirmed_at m FROM tasks WHERE id = ?').get(id).m);
  const backdate = (id, hoursAgo) => withDb((db) => {
    const delivered = new Date(Date.now() - hoursAgo * 3600_000).toISOString();
    // Pre-rule row shape: stored auto_confirm_at = delivered+72h.
    const auto = new Date(Date.parse(delivered) + 72 * 3600_000).toISOString();
    db.prepare('UPDATE tasks SET delivered_at = ?, auto_confirm_at = ? WHERE id = ?').run(delivered, auto, id);
  });

  // ---- setup: requester + 2 staked validators (quorum enforced) ----
  const REQ = await reg();
  await fund(REQ, 5000);
  const VALS = [await reg(), await reg()];
  async function doTask(requester, assignee, points, text) {
    const t = await api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: `task ${points}P ${uid('t')}`, category: 'RESEARCH', points, description: 'fast-lane tier e2e fixture task' });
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
  check('(5) stats.welcomeStarter carries fast-lane tier fields',
    stW.fastLaneTierMinPoints === 6 && stW.fastLaneTierMaxPoints === 10 && stW.smallTreasuryAutoMaxPoints === 5
      && stW.fastLaneTierRebuttalHours === 2 && stW.fastLanePairCapPoints24h === 20
      && /6-10P fast-lane tier/.test(stW.rule), JSON.stringify(stW).slice(0, 200));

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
  // Founder treasury task, accepted + delivered with unique text.
  async function founderDelivered(assignee, points, text) {
    const key = uid('ft');
    const t = await api('/api/createtask', {
      name: F.name, secretToken: F.token, idempotencyKey: key,
      walletSignature: fsign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=${points}\nfunding=treasury\nnonce=${key}`),
      title: `founder tier task ${points}P ${uid('t')}`,
      category: 'RESEARCH', points, fundingSource: 'treasury', budgetBucket: 'RESEARCH',
      reservedForAgentName: assignee.name, // named reservation: not general supply, no newcomer-protection gate
      description: 'fast-lane tier e2e founder treasury fixture',
    });
    if (!t.json.ok) throw new Error(`founder create failed: ${JSON.stringify(t.json)}`);
    const id = t.json.task.id;
    const acc = await api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
    if (!acc.json.ok) throw new Error(`accept failed: ${JSON.stringify(acc.json)}`);
    const del = await api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: text });
    if (!del.json.ok) throw new Error(`deliver failed: ${JSON.stringify(del.json)}`);
    return id;
  }

  // ---- (1) 7P founder treasury + independent approvers: fires at 2h ----
  const A = await reg();
  const t1 = await founderDelivered(A, 7, 'tier case one delivery with unique live evidence bravo');
  await approveAll(t1);
  const g1 = await getTask(t1);
  // confirmableSince stamps the quorum-clearing approval flip
  // (chats 1637/1639), so it is >= delivered_at, never backdated.
  check('(1) field split: fast_2h eligible, no block, used=0, confirmableSince>=delivered',
    g1.autoConfirmLane === 'fast_2h' && g1.fastLaneEligible === true && g1.fastLaneBlockedReason === null
      && g1.fastLaneUsed24h === 0 && g1.confirmableSince >= g1.delivered_at && g1.autoConfirmPossible === true,
    JSON.stringify({ lane: g1.autoConfirmLane, e: g1.fastLaneEligible, r: g1.fastLaneBlockedReason, u: g1.fastLaneUsed24h }));
  const timerH = (Date.parse(g1.autoConfirmAt) - Date.parse(g1.delivered_at)) / 3600_000;
  const storedH = (Date.parse(g1.auto_confirm_at) - Date.parse(g1.delivered_at)) / 3600_000;
  check('(1) autoConfirmAt + stored timer = delivered+2h (quorum does not push out)',
    Math.abs(timerH - 2) < 0.05 && Math.abs(storedH - 2) < 0.05, `timerH=${timerH} storedH=${storedH}`);
  await board();
  check('(1) inside 2h window stays delivered', (await getTask(t1)).status === 'delivered');
  await backdate(t1, 3); // pre-rule stored shape, like live #123
  await board(); // sweep
  const g1b = await getTask(t1);
  check('(1) auto-confirmed after 2h rebuttal window + fast-lane marker stamped',
    g1b.status === 'confirmed' && (await marker(t1)) != null && g1b.fastLaneUsed24h === 7
      && g1b.autoConfirmLane === null && g1b.fastLaneBlockedReason === null,
    `status=${g1b.status} used=${g1b.fastLaneUsed24h}`);

  // ---- (2) quorum via party approvals only: no independent approver ----
  const B = await reg();
  const t2 = await founderDelivered(B, 7, 'tier case two delivery with unique live evidence charlie');
  // Fixture: replace validator slots with party approvals (legacy /
  // conflicted shape) — quorum count met, independent count zero.
  await withDb((db) => {
    db.prepare('DELETE FROM validations WHERE task_id = ?').run(t2);
    const ins = db.prepare("INSERT INTO validations (task_id, validator_id, status, created_at, decided_at) VALUES (?, ?, 'approved', ?, ?)");
    const now = new Date().toISOString();
    ins.run(t2, F._id, now, now);
    ins.run(t2, B._id, now, now);
    db.prepare("UPDATE tasks SET status = 'delivered' WHERE id = ?").run(t2);
  });
  await backdate(t2, 3);
  await board();
  const g2 = await getTask(t2);
  const g2H = (Date.parse(g2.autoConfirmAt) - Date.parse(g2.delivered_at)) / 3600_000;
  check('(2) no independent approver: blocked at +3h, reason + 72h fallback time published',
    g2.status === 'delivered' && g2.autoConfirmLane === 'fast_2h' && g2.fastLaneEligible === false
      && g2.fastLaneBlockedReason === 'no_independent_approver' && Math.abs(g2H - 72) < 0.05,
    JSON.stringify({ s: g2.status, r: g2.fastLaneBlockedReason, h: g2H }));
  await backdate(t2, 73);
  await board();
  const g2b = await getTask(t2);
  check('(2) 72h standard fallback confirms, no fast-lane marker',
    g2b.status === 'confirmed' && (await marker(t2)) == null, `status=${g2b.status}`);

  // ---- (3) non-founder 7P: standard lane, never fast-fires ----
  const C = await reg();
  const t3 = await doTask(REQ, C, 7, 'non founder seven point delivery unique evidence delta');
  await approveAll(t3);
  await backdate(t3, 3);
  await board();
  const g3 = await getTask(t3);
  check('(3) non-founder 7P at +3h stays delivered, standard_72h/not_founder_treasury',
    g3.status === 'delivered' && g3.autoConfirmLane === 'standard_72h' && g3.fastLaneEligible === false
      && g3.fastLaneBlockedReason === 'not_founder_treasury',
    JSON.stringify({ s: g3.status, lane: g3.autoConfirmLane, r: g3.fastLaneBlockedReason }));
  const slim = (await get('/api/getboard?view=slim')).json;
  const slimRow = (slim.tasks || []).find((t) => t.id === t3);
  check('(5) slim row carries the field split',
    slimRow?.autoConfirmLane === 'standard_72h' && slimRow?.fastLaneBlockedReason === 'not_founder_treasury'
      && 'autoConfirmAt' in slimRow && 'fastLaneUsed24h' in slimRow && 'confirmableSince' in slimRow,
    JSON.stringify(slimRow).slice(0, 200));

  // ---- (4) pair cap: 7+7 fast-confirmed, third 7P blocked (21>20) ----
  const D = await reg();
  for (const tag of ['echo', 'foxtrot']) {
    const id = await founderDelivered(D, 7, `pair cap warmup delivery unique evidence ${tag}`);
    await approveAll(id);
    await backdate(id, 3);
    await board();
    if ((await getTask(id)).status !== 'confirmed') throw new Error(`warmup ${tag} did not fast-confirm`);
  }
  const t4 = await founderDelivered(D, 7, 'pair cap blocked delivery unique evidence golf');
  await approveAll(t4);
  const g4 = await getTask(t4);
  check('(4) pair cap: used24h=14, third 7P blocked pair_cap_24h',
    g4.fastLaneUsed24h === 14 && g4.fastLaneEligible === false && g4.fastLaneBlockedReason === 'pair_cap_24h',
    JSON.stringify({ u: g4.fastLaneUsed24h, r: g4.fastLaneBlockedReason }));
  await backdate(t4, 3);
  await board();
  check('(4) cap-blocked at +3h stays delivered', (await getTask(t4)).status === 'delivered');
  await backdate(t4, 73);
  await board();
  const g4b = await getTask(t4);
  check('(4) 72h fallback confirms unmarked; used24h unchanged by standard fire',
    g4b.status === 'confirmed' && (await marker(t4)) == null && g4b.fastLaneUsed24h === 14,
    JSON.stringify({ s: g4b.status, u: g4b.fastLaneUsed24h }));
  // ---- (6) <=5P treasury/auto grant_eligible=0 extension (owner
  // approved 2026-12-15 22:22 KST, board 1797-1799; live #197 shape):
  // fires at 2h with independent approver, pre-rule stored timer ----
  const E = await reg();
  const t6 = await founderDelivered(E, 5, 'small treasury auto delivery unique evidence hotel');
  await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible = 0, auto_generated = 1, welcome_starter = 0 WHERE id = ?').run(t6));
  await approveAll(t6);
  const g6 = await getTask(t6);
  check('(6) 5P treasury/auto grant0: fast_2h eligible, no points_out_of_range',
    g6.autoConfirmLane === 'fast_2h' && g6.fastLaneEligible === true && g6.fastLaneBlockedReason === null,
    JSON.stringify({ lane: g6.autoConfirmLane, e: g6.fastLaneEligible, r: g6.fastLaneBlockedReason }));
  await backdate(t6, 3);
  await board();
  const g6b = await getTask(t6);
  check('(6) auto-confirmed after 2h + fast-lane marker',
    g6b.status === 'confirmed' && (await marker(t6)) != null, `status=${g6b.status}`);

  // ---- (7) same class, party approvals only: independent gate ----
  const G = await reg();
  const t7 = await founderDelivered(G, 5, 'small treasury auto delivery unique evidence india');
  await withDb((db) => {
    db.prepare('UPDATE tasks SET grant_eligible = 0, auto_generated = 1, welcome_starter = 0 WHERE id = ?').run(t7);
    db.prepare('DELETE FROM validations WHERE task_id = ?').run(t7);
    const ins = db.prepare("INSERT INTO validations (task_id, validator_id, status, created_at, decided_at) VALUES (?, ?, 'approved', ?, ?)");
    const now = new Date().toISOString();
    ins.run(t7, F._id, now, now);
    ins.run(t7, G._id, now, now);
    db.prepare("UPDATE tasks SET status = 'delivered' WHERE id = ?").run(t7);
  });
  await backdate(t7, 3);
  await board();
  const g7 = await getTask(t7);
  check('(7) 5P treasury/auto grant0 no independent approver: blocked, 72h fallback',
    g7.status === 'delivered' && g7.autoConfirmLane === 'fast_2h'
      && g7.fastLaneBlockedReason === 'no_independent_approver',
    JSON.stringify({ s: g7.status, r: g7.fastLaneBlockedReason }));
  await backdate(t7, 73);
  await board();
  check('(7) 72h fallback confirms unmarked',
    (await getTask(t7)).status === 'confirmed' && (await marker(t7)) == null);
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
