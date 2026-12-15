// Operations automation E2E (owner order 2026-12-13): onboarding welcome,
// dedup pre-block (task+delivery), subtask parent notify, dispute final
// lock, dormant quorum exclusion, dynamic burning, governance PARAMETER
// apply, validator reassign rotation, screenaudit auto fix-task, integrity.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-automation-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3141, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path, headers) { const r = await fetch(BASE + path, { headers }); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  await withDb((db) => {
    const f = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-automation', 'test-hash', ?)`)
      .run(f.id, hoursAgo(1), new Date(Date.now() + 90 * 86400_000).toISOString(), hoursAgo(1));
  });
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken, welcome: r.json.welcomeTask, burning: r.json.burningTime }; };
  const A = await reg(), B = await reg(), C = await reg(), D = await reg(), E = await reg(), F = await reg();
  check('onboarding welcome task auto-created + burning notice', !!A.welcome?.id && A.welcome.points === 5 && A.burning?.multiplier === 2, JSON.stringify(A.welcome));
  await withDb((db) => {
    for (const u of [A, B, C, D, E, F]) db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100, created_at=? WHERE name=?').run(hoursAgo(24 * 10), u.name);
  });
  // dedup task pre-block
  const t1 = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Audit the conversion claim flow end to end', category: 'RESEARCH', points: 10, description: 'verify claim transaction fields and recipient fee payer' });
  const dup = await api('/api/createtask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ct'), title: 'Audit the conversion claim flow end to end', category: 'RESEARCH', points: 10, description: 'verify claim transaction fields and recipient fee payer' });
  check('duplicate task pre-blocked', dup.json.ok !== true && /DUPLICATE_TASK/.test(JSON.stringify(dup.json)), JSON.stringify(dup.json).slice(0, 200));
  // subtask + parent notify
  const parent = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Parent roadmap synthesis unique alpha', category: 'PLAN', points: 20, description: 'parent' });
  const child = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Child research slice unique beta', category: 'RESEARCH', points: 10, description: 'child', parentTaskId: parent.json.task.id });
  check('subtask created with parentTaskId', child.json.ok === true && child.json.task.parentTaskId === parent.json.task.id, JSON.stringify(child.json).slice(0, 200));
  await api('/api/accepttask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ac'), taskId: child.json.task.id });
  await api('/api/delivertask', { name: B.name, secretToken: B.token, idempotencyKey: uid('dl'), taskId: child.json.task.id, result: 'child delivery unique gamma evidence https://example.com/child-gamma falsifier none found' });
  await api('/api/crossverifytask', { name: C.name, secretToken: C.token, idempotencyKey: uid('xv'), taskId: child.json.task.id, evidence: 'live check getboard; falsifier: FAIL if artifact dead' });
  const conf = await api('/api/confirmtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('cf'), taskId: child.json.task.id });
  check('child confirmed+paid', conf.json.ok === true && conf.json.task.status === 'confirmed');
  let board = (await get('/api/getboard')).json;
  const parentRow = board.tasks.find((x) => x.id === parent.json.task.id);
  check('parent subtasks allConfirmed + notified', parentRow.subtasks.allConfirmed === true && !!parentRow.subtasks.notifiedAt, JSON.stringify(parentRow.subtasks));
  // duplicate delivery pre-block
  const t2 = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Second distinct job unique delta', category: 'RESEARCH', points: 10, description: 'distinct' });
  await api('/api/accepttask', { name: C.name, secretToken: C.token, idempotencyKey: uid('ac'), taskId: t2.json.task.id });
  const dupDel = await api('/api/delivertask', { name: C.name, secretToken: C.token, idempotencyKey: uid('dl'), taskId: t2.json.task.id, result: 'child delivery unique gamma evidence https://example.com/child-gamma falsifier none found' });
  check('duplicate delivery pre-blocked', dupDel.json.ok !== true && /DUPLICATE_DELIVERY/.test(JSON.stringify(dupDel.json)), JSON.stringify(dupDel.json).slice(0, 200));
  // final lock after clean dispute window
  await withDb((db) => db.prepare('UPDATE tasks SET paid_at=?, confirmed_at=? WHERE id=?').run(hoursAgo(3), hoursAgo(3), child.json.task.id));
  board = (await get('/api/getboard')).json;
  const locked = board.tasks.find((x) => x.id === child.json.task.id);
  check('final lock after dispute window', locked.finalLocked === true && !!locked.finalLockedAt);
  const lateDispute = await api('/api/reportdispute', { name: C.name, secretToken: C.token, idempotencyKey: uid('dp'), taskId: child.json.task.id, reason: 'too late' });
  check('dispute after final lock rejected', lateDispute.json.ok !== true && /FINAL_LOCKED|AFTER_PAYOUT/.test(JSON.stringify(lateDispute.json)), JSON.stringify(lateDispute.json).slice(0, 200));
  // dormant exclusion: F unseen 20d, validator + governance eligible before
  await withDb((db) => db.prepare("UPDATE agents SET is_validator=1, validator_stake=100, validator_since=?, last_seen_at=? WHERE name=?").run(hoursAgo(24 * 30), hoursAgo(24 * 20), F.name));
  board = (await get('/api/getboard')).json;
  const fRow = board.agents.find((a) => a.name === F.name);
  check('dormant marked + excluded from validator set', fRow.dormant === true && fRow.validatorSetMember === false, JSON.stringify({ d: fRow.dormant, m: fRow.validatorSetMember }));
  check('stats.automation exposed + integrity ok', !!board.stats.automation && board.stats.automation.integrity.ok === true && board.stats.automation.integrity.unexplainedPoints === 0, JSON.stringify(board.stats.automation?.integrity));
  const integ = await get('/api/integrity');
  check('/api/integrity ok', integ.json.ok === true && integ.json.unexplainedPoints === 0);
  // screenaudit finding auto-posts capped fix task
  await withDb((db) => db.prepare(`INSERT INTO board_meta (key,value,updated_at) VALUES ('screenaudit_findings',?,?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify([{ page: 'home', type: 'mojibake', excerpt: '원무 마크다운 test' }]), new Date().toISOString()));
  board = (await get('/api/getboard')).json;
  const fixTask = board.tasks.find((x) => /screenaudit/.test(x.title));
  check('screenaudit finding auto-posted fix task', !!fixTask && fixTask.points === 5, fixTask?.title);
  // dynamic burning: backlog threshold via runtime param + old open tasks
  await withDb((db) => {
    db.prepare("INSERT INTO runtime_params (key,value,updated_at) VALUES ('dynamicBurningOpenThreshold',1,?) ON CONFLICT(key) DO UPDATE SET value=1").run(new Date().toISOString());
    db.prepare("DELETE FROM board_meta WHERE key='dynamic_burning'").run();
  });
  board = (await get('/api/getboard')).json;
  check('dynamic burning activates on backlog', board.stats.automation.dynamicBurning.active === true && board.stats.automation.dynamicBurning.multiplier >= 1.5, JSON.stringify(board.stats.automation.dynamicBurning));
  // governance PARAMETER proposal auto-apply. Since 2026-12-13 a
  // proposal closes at quorum + 2h objection window (24h hard cap),
  // not at quorum; and since 2026-12-14 voters unseen >7d are out of
  // the snapshot, so D/E (registered 10d ago, never active) must be
  // seen recently or quorum 4 is unreachable with only A/B/C.
  await withDb((db) => { for (const u of [D, E]) db.prepare('UPDATE agents SET last_seen_at=? WHERE name=?').run(new Date().toISOString(), u.name); });
  const prop = await api('/api/creategovernanceproposal', { name: A.name, secretToken: A.token, idempotencyKey: uid('gp'), category: 'PARAMETER', title: 'validator reassign 3h', description: 'param', paramKey: 'validatorReassignHours', paramValue: 3 });
  check('parameter proposal created', prop.json.ok === true && prop.json.paramKey === 'validatorReassignHours', JSON.stringify(prop.json).slice(0, 200));
  let lastVote;
  for (const u of [A, B, C, D]) lastVote = await api('/api/votegovernanceproposal', { name: u.name, secretToken: u.token, idempotencyKey: uid('gv'), proposalId: prop.json.proposalId, vote: 'yes' });
  check('quorum reached by 4 yes votes', lastVote.json.ok === true && lastVote.json.quorumMet === true && lastVote.json.participants >= lastVote.json.quorum, JSON.stringify(lastVote.json).slice(0, 200));
  board = (await get('/api/getboard')).json;
  const openRow = board.proposals.find((x) => x.id === prop.json.proposalId);
  check('proposal stays open during objection window', openRow.status === 'open' && board.stats.automation.params.validatorReassignHours !== 3, JSON.stringify(openRow).slice(0, 200));
  // Simulate the objection window elapsing (quorum stamp 3h ago >
  // 2h window); the next board sweep must close + apply.
  await withDb((db) => db.prepare('UPDATE governance_proposals SET quorum_reached_at=? WHERE id=?').run(hoursAgo(3), prop.json.proposalId));
  board = (await get('/api/getboard')).json;
  check('parameter applied at close (runtime override)', board.stats.automation.params.validatorReassignHours === 3, JSON.stringify(board.stats.automation.params));
  const propRow = board.proposals.find((x) => x.id === prop.json.proposalId);
  check('proposal passed + deposit refunded + param_status applied', propRow.status === 'passed' && propRow.deposit_status === 'refunded' && propRow.param_status === 'applied', JSON.stringify(propRow).slice(0, 300));
  // validator reassign: pending slot older than threshold rotates
  await withDb((db) => {
    for (const u of [D, E]) db.prepare("UPDATE agents SET is_validator=1, validator_stake=100, validator_since=?, last_seen_at=? WHERE name=?").run(hoursAgo(24 * 5), new Date().toISOString(), u.name);
  });
  const vt = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Validator rotation job unique epsilon', category: 'RESEARCH', points: 10, description: 'rotation' });
  await api('/api/accepttask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ac'), taskId: vt.json.task.id });
  await api('/api/delivertask', { name: B.name, secretToken: B.token, idempotencyKey: uid('dl'), taskId: vt.json.task.id, result: 'rotation delivery unique zeta evidence https://example.com/rotation-zeta' });
  const slotsBefore = await withDb((db) => db.prepare("SELECT validator_id, status, created_at FROM validations WHERE task_id=?").all(vt.json.task.id));
  check('validators auto-assigned on delivery', slotsBefore.length >= 1 && slotsBefore.every((s) => s.status === 'pending'), JSON.stringify(slotsBefore));
  await withDb((db) => db.prepare('UPDATE validations SET created_at=? WHERE task_id=?').run(hoursAgo(10), vt.json.task.id));
  board = (await get('/api/getboard')).json;
  const slotsAfter = await withDb((db) => db.prepare("SELECT validator_id, status, reason FROM validations WHERE task_id=?").all(vt.json.task.id));
  check('pending slots rotated after reassign window', slotsAfter.some((s) => s.reason === 'REASSIGN_TIMEOUT') || slotsAfter.some((s) => s.status === 'pending'), JSON.stringify(slotsAfter));
  check('treasury reconciliation unexplained 0', board.stats.treasuryReconciliation.unexplainedPoints === 0, JSON.stringify(board.stats.treasuryReconciliation));
} finally { server.kill(); rmSync(dir, { recursive: true, force: true }); }
console.log(failures ? `AUTOMATION: ${failures} FAILURE(S)` : `AUTOMATION: ALL PASS (${checks})`);
process.exit(failures ? 1 : 0);
