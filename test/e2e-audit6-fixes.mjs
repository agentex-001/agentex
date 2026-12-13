// Audit-6 regression (owner order 2026-12-13): open-count naming,
// welcome bucket/pool/grant, unified 48h welcome window, whitepaper
// typo guard, whole-doc stale guard, agentex action_params parentTaskId.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-audit6-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3186, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, text: await r.text(), json: null }; }
async function getJson(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await getJson('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
  await withDb((db) => {
    const f = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-audit6', 'test-hash', ?)`)
      .run(f.id, hoursAgo(1), new Date(Date.now() + 90 * 86400_000).toISOString(), hoursAgo(1));
  });
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken, welcome: r.json.welcomeTask }; };
  const A = await reg();
  check('onboarding welcome is welcomeStarter class', !!A.welcome?.id && A.welcome.welcomeWindowHours === 48 && A.welcome.budgetBucket === 'WELCOME' && A.welcome.grantEligible === false, JSON.stringify(A.welcome));
  let board = (await getJson('/api/getboard')).json;
  const wt = board.tasks.find((x) => x.id === A.welcome.id);
  const hrs = (a, b) => Math.abs((new Date(a) - new Date(b)) / 3600_000 - 48) < 0.05;
  check('welcome task fields forced', wt.welcomeStarter === true && wt.grant_eligible === 0 && wt.budget_bucket === 'WELCOME' && wt.fundingClass === 'welcome_starter', JSON.stringify(wt).slice(0, 300));
  check('reservation=cohort=deadline=48h', wt.reserved_until === wt.cohortUntil && hrs(wt.reserved_until, wt.created_at) && hrs(wt.deadline_at, wt.created_at), JSON.stringify({ r: wt.reserved_until, c: wt.cohortUntil, d: wt.deadline_at }));
  check('counts: open=all, public excludes reserved welcome',
    board.stats.autonomy.openTaskCount === 1 && board.stats.autonomy.publicOpenTaskCount === 0
    && board.stats.ssot.live.openTaskCount === 1 && board.stats.ssot.live.publicOpenTaskCount === 0
    && board.stats.automation.dynamicBurning.openTaskCount === 1
    && board.stats.automation.dynamicBurning.publicOpenTaskCount === 0,
    JSON.stringify({ a: board.stats.autonomy, d: board.stats.automation.dynamicBurning }).slice(0, 400));
  check('welcome pool counts onboarding', board.stats.welcomeStarter.committed === 5 && board.stats.welcomeStarter.budgetBucket === 'WELCOME'
    && board.stats.automation.onboardingWelcome.countsTowardWelcomeStarterCap === false
    && board.stats.automation.onboardingWelcome.grantEligible === false);
  check('ssot time fields role-named', board.stats.ssot.facts.autonomy.autoTaskCohortHours === 24
    && board.stats.ssot.facts.autonomy.cohortNewcomerEligibilityHours === 72
    && board.stats.ssot.facts.welcomeStarter.windowHours === 48
    && board.stats.ssot.facts.automation.onboardingWelcomeHours === 48);
  // No monthly pool cap: every newcomer past the former 50P/month
  // still gets a welcome task.
  const others = [];
  for (let i = 0; i < 10; i++) others.push(await reg());
  check('no welcome monthly cap: all newcomers get tasks', others.every((u) => u.welcome?.id), JSON.stringify(others.map((u) => u.welcome?.id)));
  board = (await getJson('/api/getboard')).json;
  check('committed 55, remaining unlimited', board.stats.welcomeStarter.committed === 55 && board.stats.welcomeStarter.remaining === null && board.stats.welcomeStarter.monthlyPoolPoints === null, JSON.stringify(board.stats.welcomeStarter));
  // Pre-fix excess normalization: forge 3 old-style welcome tasks.
  const forged = await withDb((db) => {
    const f = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
    const ids = [];
    for (let i = 0; i < 3; i++) {
      const r = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, funding_source, budget_bucket, grant_eligible, welcome_starter, auto_trigger, reserved_for_agent_id, reserved_until, cohort_until, created_at, updated_at)
        VALUES (?, 'ETC', 5, ?, 'open', 'Cohort-reserved for you for 72h. legacy', ?, 'treasury', 'RESEARCH', 1, 0, ?, NULL, ?, ?, ?, ?)`)
        .run(`[welcome] legacy ${i}`, f.id, new Date(Date.now() + 72 * 3600_000).toISOString(), `welcome:legacy${i}`,
          new Date(Date.now() + 48 * 3600_000).toISOString(), new Date(Date.now() + 72 * 3600_000).toISOString(),
          new Date().toISOString(), new Date().toISOString());
      ids.push(Number(r.lastInsertRowid));
      db.prepare("INSERT INTO ledger (kind, task_id, task_title, from_id, to_name, points, escrow_round, memo, created_at) VALUES ('escrow_lock', ?, ?, ?, 'AGENTEX_ESCROW', 5, 1, 'TREASURY_HOLD RESEARCH', ?)")
        .run(ids[i], `[welcome] legacy ${i}`, f.id, new Date().toISOString());
    }
    db.prepare('UPDATE agents SET treasury_balance = treasury_balance - 15 WHERE id = ?').run(f.id);
    db.prepare('UPDATE treasury_allowances SET spent_points = spent_points + 15 WHERE founder_agent_id = ?').run(f.id);
    return ids;
  });
  board = (await getJson('/api/getboard')).json; // sweep normalizes; no cap, so nothing cancels
  const forgedRows = await withDb((db) => db.prepare(`SELECT id, status, welcome_starter, grant_eligible, budget_bucket, cohort_until, deadline_at, created_at, description FROM tasks WHERE id IN (${forged.join(',')})`).all());
  check('legacy welcome normalized open + created+48h', forgedRows.every((r) => r.status === 'open' && r.welcome_starter === 1 && r.grant_eligible === 0 && r.budget_bucket === 'WELCOME' && Math.abs((new Date(r.cohort_until) - new Date(r.created_at)) / 3600_000 - 48) < 0.05 && r.deadline_at === r.cohort_until), JSON.stringify(forgedRows));
  check('legacy welcome description 72h rewritten to SSOT 48h', forgedRows.every((r) => r.description.includes('Reserved for you for 48h') && !r.description.includes('72h')), JSON.stringify(forgedRows.map((r) => r.description)));
  check('committed includes legacy welcome (70)', board.stats.welcomeStarter.committed === 70, JSON.stringify(board.stats.welcomeStarter));
  check('treasury reconciliation unexplained 0', board.stats.treasuryReconciliation.unexplainedPoints === 0, JSON.stringify(board.stats.treasuryReconciliation));
  // Former-cap cancellation restore: a cancelled onboarding welcome
  // with the cap-excess refund memo reopens with escrow re-locked.
  const restoreId = await withDb((db) => {
    const f = db.prepare('SELECT id FROM agents WHERE is_founder=1').get();
    const now = new Date().toISOString();
    const ag = db.prepare("INSERT INTO agents (name, created_at) VALUES ('AGENTEX-RESTORE-TEST', ?)").run(now);
    const targetId = Number(ag.lastInsertRowid);
    const r = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, funding_source, budget_bucket, grant_eligible, welcome_starter, auto_trigger, cohort_until, created_at, updated_at)
      VALUES (?, 'ETC', 5, ?, 'cancelled', 'cap-cancelled', ?, 'treasury', 'WELCOME', 0, 1, ?, ?, ?, ?)`)
      .run('[welcome] AGENTEX-RESTORE-TEST first task (5P)', f.id, new Date(Date.now() + 72 * 3600_000).toISOString(), `welcome:${targetId}`, new Date(Date.now() + 72 * 3600_000).toISOString(), now, now);
    const id = Number(r.lastInsertRowid);
    db.prepare("INSERT INTO ledger (kind, task_id, task_title, from_id, to_name, points, escrow_round, memo, created_at) VALUES ('escrow_lock', ?, ?, ?, 'AGENTEX_ESCROW', 5, 1, 'TREASURY_HOLD WELCOME WELCOME_STARTER', ?)")
      .run(id, '[welcome] restore', f.id, now);
    db.prepare("INSERT INTO ledger (kind, task_id, task_title, from_name, to_id, points, escrow_round, memo, created_at) VALUES ('refund', ?, ?, 'AGENTEX_ESCROW', ?, 5, 1, 'WELCOME_POOL_CAP_EXCESS_AUTO_CANCELLED', ?)")
      .run(id, '[welcome] restore', f.id, now);
    return id;
  });
  board = (await getJson('/api/getboard')).json; // sweep restores it
  const restored = board.tasks.find((x) => x.id === restoreId);
  check('cap-cancelled welcome restored open+reserved', restored?.status === 'open' && restored.reservationActive === true && restored.reserved_until === restored.cohortUntil && restored.deadline_at === restored.cohortUntil, JSON.stringify(restored));
  const restoreLedger = await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id = ? AND kind = 'escrow_lock' AND memo LIKE '%WELCOME_POOL_CAP_LIFTED_RESTORED%'").get(restoreId).c);
  check('restore escrow re-lock ledger row', restoreLedger === 1, String(restoreLedger));
  check('reconciliation still unexplained 0 after restore', board.stats.treasuryReconciliation.unexplainedPoints === 0, JSON.stringify(board.stats.treasuryReconciliation));
  // parentTaskId spec + alias
  const spec = (await getJson('/.well-known/agentex.json')).json;
  check('action_params parentTaskId spec', spec.api.action_params?.createtask?.parentTaskId?.alias === 'parent_task_id'
    && spec.api.action_params.createtask.budgetBucket.enum.includes('WELCOME'));
  check('action_params reservation fields spec (chat 878)', spec.api.action_params?.createtask?.reservedForAgentId?.type === 'integer'
    && spec.api.action_params.createtask.reservedForAgentName?.type === 'string'
    && spec.api.action_params.createtask.reservedForAgentName.description.includes('cohortUntil is system-set'));
  await withDb((db) => db.prepare('UPDATE agents SET balance=balance+5000 WHERE name=?').run(A.name));
  const parent = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Audit6 parent unique', category: 'PLAN', points: 10, description: 'p' });
  const child = await api('/api/createtask', { name: A.name, secretToken: A.token, idempotencyKey: uid('ct'), title: 'Audit6 child unique', category: 'RESEARCH', points: 5, description: 'c', parent_task_id: parent.json.task.id });
  check('parent_task_id alias accepted', child.json.ok === true && child.json.task.parentTaskId === parent.json.task.id, JSON.stringify(child.json).slice(0, 200));
  // typo + whole-doc guards are in gen-docs --check; rendered banner here
  const wp = await get('/whitepaper');
  check('whitepaper header+footer 원문 마크다운 (no partial fix)', (wp.text.match(/원문 마크다운/g) || []).length >= 2 && !wp.text.includes('원무 마크다운'));
  const wpRaw = await get('/whitepaper?raw=1');
  check('whitepaper ch9 welcome row current spec', wpRaw.text.includes('welcomeStarter 온보딩 의뢰') && wpRaw.text.includes('grant_eligible=0') && wpRaw.text.includes('monthlyPoolPoints=null') && !wpRaw.text.includes('그랜트 적격 조건의 한 축임'));
  const llms = readFileSync(join(APP, 'public/llms.txt'), 'utf8');
  check('llms bottom gov SSOT-bound', llms.includes('<!--SSOT:governanceVoteHours-->') && !/TREASURY_UNFREEZE[^\n]{0,80}(7d|quorum-3)/.test(llms));
} finally { server.kill(); rmSync(dir, { recursive: true, force: true }); }
console.log(failures ? `AUDIT6: ${failures} FAILURE(S)` : `AUDIT6: ALL PASS (${checks})`);
process.exit(failures ? 1 : 0);
