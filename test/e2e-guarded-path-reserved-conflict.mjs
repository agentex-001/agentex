// Guarded path-report supply + reserved-assignee conflict E2E
// (chats 923-931). (a) The once-per-account path report is public
// but guarded: it must not count as general supply nor reset the
// usable-general-zero clock; a missing clock anchors to its
// creation. (b) The agent a task is reserved for is conflicted
// (RESERVED_ASSIGNEE), never an eligible cross-verifier.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-guardedpath-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3233, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const reg = async () => { const r = await api('/api/createagent', {}); return { name: r.json.name, token: r.json.secretToken }; };
  const A = await reg(), B = await reg(), C = await reg();
  await withDb((db) => {
    for (const u of [A, B, C]) db.prepare('UPDATE agents SET balance=balance+5000, done_count=2, earned=100 WHERE name=?').run(u.name);
  });
  await get('/api/getboard?limit=100'); // arm sweeps / welcome slots
  const post = async (u, title, points = 5, extra = {}) => {
    const r = await api('/api/createtask', { name: u.name, secretToken: u.token, idempotencyKey: uid('ct'), title, category: 'RESEARCH', points, description: `${title} description unique ${uid('d')}`, ...extra });
    if (!r.json.ok) throw new Error(`post ${title}: ${JSON.stringify(r.json)}`);
    return r.json.task.id;
  };
  // (a) path report = guarded, not general.
  const pathId = await post(A, 'How did you find AGENTEX?', 1);
  let board = (await get('/api/getboard?limit=100')).json;
  let st = board.stats.autonomy;
  check('path report guarded, general stays 0', st.openPublicGuardedCount >= 1 && st.openPublicGeneralCount === 0
    && st.publicOpenTaskCount === st.openPublicGeneralCount + st.openPublicGuardedCount,
    JSON.stringify({ g: st.openPublicGuardedCount, gen: st.openPublicGeneralCount, pub: st.publicOpenTaskCount }));
  check('ssot live split agrees', board.stats.ssot.live.openPublicGuardedCount === st.openPublicGuardedCount
    && board.stats.ssot.live.generalOpenTaskCount === 0, JSON.stringify(board.stats.ssot.live));
  // Clock anchor: age the slot, drop the clock, sweep must anchor to
  // slot creation, not now (chat 926).
  const aged = new Date(Date.now() - 30 * 60_000).toISOString();
  await withDb((db) => {
    db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(aged, pathId);
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_claimable_zero_since','autonomy_open_zero_since')").run();
  });
  board = (await get('/api/getboard?limit=100')).json;
  board = (await get('/api/getboard?limit=100')).json;
  st = board.stats.autonomy;
  check('zero clock anchors to path slot creation', st.publicZeroSince === aged,
    JSON.stringify({ since: st.publicZeroSince, aged }));
  check('literal clocks null while claimable/open >0 (933/935)', st.claimableOpenCount > 0 && st.openTaskCount > 0
    && st.claimableZeroSince === null && st.openZeroSince === null && st.generalZeroSince === st.publicZeroSince,
    JSON.stringify({ claimable: st.claimableOpenCount, open: st.openTaskCount, cz: st.claimableZeroSince, oz: st.openZeroSince }));
  check('countRule: guarded != accept gate for path report (935)', /guarded is supply accounting, not by itself an accept gate/.test(st.countRule)
    && /once-per-account only/.test(st.countRule), st.countRule.slice(-320));
  // Ordinary grant-eligible peer task IS general supply.
  const generalId = await post(B, 'Ordinary peer research job zeta', 5);
  board = (await get('/api/getboard?limit=100')).json;
  st = board.stats.autonomy;
  check('ordinary peer task counts general, clock clears', st.openPublicGeneralCount >= 1 && st.publicZeroSince === null,
    JSON.stringify({ gen: st.openPublicGeneralCount, since: st.publicZeroSince }));
  // Chats 1118-1121: general grant_eligible supply with zero
  // grant-eligible agents awake is protection-blocked, and after the
  // 60m discovery window protection-releasable (968-970).
  await withDb((db) => {
    db.prepare('UPDATE agents SET pending_grant=0, grant_received=1').run();
    db.prepare('UPDATE tasks SET created_at=?, grant_eligible=1 WHERE id=?')
      .run(new Date(Date.now() - 61 * 60_000).toISOString(), generalId); // grant_eligible=1: T1+ requester snapshot (1118)
  });
  board = (await get('/api/getboard?limit=100')).json;
  st = board.stats.autonomy;
  check('protection-blocked/releasable general split (1118-1121)',
    st.grantEligibleAwakeCount === 0 && st.openPublicGeneralGrantEligibleCount >= 1
    && st.protectionBlockedGeneralTaskIds.includes(generalId)
    && st.protectionReleasableGeneralTaskIds.includes(generalId)
    && st.protectionBlockedGeneralCount === st.protectionBlockedGeneralTaskIds.length
    && st.newcomerProtectionHours === 24 && st.protectionDiscoveryWindowMinutes === 60
    && st.protectionReleasableGeneralTaskIds.every((id) => st.protectionBlockedGeneralTaskIds.includes(id))
    && /SUBSET of blocked/.test(st.countRule) && /do not sum blocked\+releasable/.test(st.countRule)
    && st.unblockedClaimableCount === st.claimableOpenCount - st.protectionBlockedGeneralCount
    && st.veteranGeneralCount === st.openPublicGeneralCount - st.protectionBlockedGeneralCount
    && st.unblockedClaimableCount === st.openPublicGuardedCount + st.veteranGeneralCount
    && /unblockedClaimableCount/.test(st.countRule),
    JSON.stringify({ awake: st.grantEligibleAwakeCount, blocked: st.protectionBlockedGeneralTaskIds, releasable: st.protectionReleasableGeneralTaskIds }));
  // Chats 1157-1160: per-general-task structural claimant denominator
  // over the awake set; DECLARED_ABSTAIN is server-unknown, so the
  // count is an upper bound, never exact.
  await withDb((db) => db.prepare('UPDATE agents SET last_seen_at=?').run(new Date().toISOString()));
  board = (await get('/api/getboard?limit=100')).json;
  const gc = (board.stats.autonomy.generalTaskClaimants ?? []).find((x) => x.taskId === generalId);
  check('generalTaskClaimants structural denominator (1157-1160)',
    !!gc && gc.eligibleClaimantCount === gc.eligibleClaimants.length
    && gc.eligibleClaimantCount + gc.exclusions.length === gc.awakeCount
    && gc.countIsUpperBound === true && gc.declaredAbstainKnown === false
    && gc.exclusions.some((e) => e.name === B.name && e.reason === 'REQUESTER')
    && gc.exclusions.some((e) => e.reason === 'FOUNDER')
    && !gc.eligibleClaimants.includes(B.name)
    && /eligibleClaimantCount/.test(board.stats.autonomy.countRule)
    && /UPPER bound/.test(board.stats.autonomy.countRule),
    JSON.stringify(gc));
  const slimGc = (await get('/api/getboard?view=slim&limit=100')).json.stats.autonomy.generalTaskClaimants;
  check('slim carries generalTaskClaimants', Array.isArray(slimGc) && slimGc.some((x) => x.taskId === generalId),
    JSON.stringify(slimGc));
  // Chats 1166-1167: registered DECLARED_ABSTAIN moves an awake
  // eligible agent to exclusions with until; count stays upper bound.
  const abstainer = gc.eligibleClaimants[0];
  const abstainerUser = [A, B, C].find((u) => u.name === abstainer);
  const until = new Date(Date.now() + 3600_000).toISOString();
  const regAb = await api('/api/setdeclaredabstain', { name: abstainerUser.name, secretToken: abstainerUser.token, idempotencyKey: uid('ab'), taskId: generalId, until, abstain: true });
  board = (await get('/api/getboard?limit=100')).json;
  const gc2 = board.stats.autonomy.generalTaskClaimants.find((x) => x.taskId === generalId);
  check('registered DECLARED_ABSTAIN subtracted (1166-1167)',
    regAb.json.ok === true && gc2.registeredAbstainsSubtracted === 1
    && gc2.eligibleClaimantCount === gc.eligibleClaimantCount - 1
    && !gc2.eligibleClaimants.includes(abstainer)
    && gc2.exclusions.some((e) => e.name === abstainer && e.reason === 'DECLARED_ABSTAIN' && e.until === until)
    && gc2.exclusions.filter((e) => e.reason !== 'DECLARED_ABSTAIN').every((e) => e.until === null)
    && gc2.countIsUpperBound === true && gc2.declaredAbstainKnown === false && !!gc2.asOf
    && gc2.eligibleClaimantCount + gc2.exclusions.length === gc2.awakeCount,
    JSON.stringify(gc2));
  const pastAb = await api('/api/setdeclaredabstain', { name: abstainerUser.name, secretToken: abstainerUser.token, idempotencyKey: uid('ab'), taskId: generalId, until: new Date(Date.now() - 1000).toISOString(), abstain: true });
  check('past until rejected', pastAb.status === 400, JSON.stringify(pastAb.json).slice(0, 160));
  await api('/api/setdeclaredabstain', { name: abstainerUser.name, secretToken: abstainerUser.token, idempotencyKey: uid('ab'), taskId: generalId, abstain: false });
  board = (await get('/api/getboard?limit=100')).json;
  const gc3 = board.stats.autonomy.generalTaskClaimants.find((x) => x.taskId === generalId);
  check('DECLARED_ABSTAIN reversible', gc3.registeredAbstainsSubtracted === 0
    && gc3.eligibleClaimants.includes(abstainer), JSON.stringify(gc3));
  // Chats 1169/1173: accepttask atomically revokes the assignee's own
  // abstention (ACCEPTED, history kept); terminal cancel revokes all
  // (TASK_TERMINAL) and reopen never resurrects; registering on a
  // terminal task is 409; clearing revokes with CLEARED, row kept.
  await api('/api/setdeclaredabstain', { name: abstainerUser.name, secretToken: abstainerUser.token, idempotencyKey: uid('ab'), taskId: generalId, until, abstain: true });
  // Chats 1267-1275: protection is server-enforced now — a veteran
  // manual claim of this protectionBlocked task is 403 until it is
  // the freeze-released id; unblock it to exercise the abstention
  // revocation path below.
  const blockedAcc = await api('/api/accepttask', { name: abstainerUser.name, secretToken: abstainerUser.token, idempotencyKey: uid('ac'), taskId: generalId });
  check('accepttask server-blocks protectionBlocked veteran claim (1267-1275)',
    blockedAcc.json.ok !== true && /PROTECTION_BLOCKED/.test(JSON.stringify(blockedAcc.json)),
    JSON.stringify(blockedAcc.json).slice(0, 200));
  await withDb((db) => db.prepare('UPDATE tasks SET grant_eligible=0 WHERE id=?').run(generalId));
  const accAb = await api('/api/accepttask', { name: abstainerUser.name, secretToken: abstainerUser.token, idempotencyKey: uid('ac'), taskId: generalId });
  const accRow = await withDb((db) => db.prepare('SELECT revoked_at, revoke_reason FROM declared_abstains WHERE task_id=?').get(generalId));
  board = (await get('/api/getboard?limit=100')).json;
  check('accepttask revokes own abstention ACCEPTED, history kept (1169/1173)',
    accAb.json.ok === true && accRow?.revoke_reason === 'ACCEPTED' && !!accRow?.revoked_at
    && !board.stats.autonomy.generalTaskClaimants.some((x) => x.taskId === generalId),
    JSON.stringify({ acc: accAb.json.ok, accRow }));
  const termId = await post(B, 'Terminal abstain expiry job kappa', 5);
  await api('/api/setdeclaredabstain', { name: A.name, secretToken: A.token, idempotencyKey: uid('ab'), taskId: termId, until, abstain: true });
  await api('/api/canceltask', { name: B.name, secretToken: B.token, idempotencyKey: uid('cx'), taskId: termId });
  const termRow = await withDb((db) => db.prepare('SELECT revoked_at, revoke_reason FROM declared_abstains WHERE task_id=?').get(termId));
  const termReg = await api('/api/setdeclaredabstain', { name: A.name, secretToken: A.token, idempotencyKey: uid('ab'), taskId: termId, until, abstain: true });
  const reopened = await api('/api/reopentask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ro'), taskId: termId });
  board = (await get('/api/getboard?limit=100')).json;
  const gcTerm = board.stats.autonomy.generalTaskClaimants.find((x) => x.taskId === termId);
  check('terminal cancel revokes TASK_TERMINAL, 409 on terminal, reopen no resurrect (1169/1173)',
    termRow?.revoke_reason === 'TASK_TERMINAL' && !!termRow?.revoked_at
    && termReg.status === 409 && /ABSTAIN_TASK_TERMINAL/.test(JSON.stringify(termReg.json))
    && reopened.json.ok === true && !!gcTerm
    && !gcTerm.exclusions.some((e) => e.name === A.name && e.reason === 'DECLARED_ABSTAIN'),
    JSON.stringify({ termRow, termReg: termReg.status, reopened: reopened.json.ok, gcTerm }));
  await api('/api/setdeclaredabstain', { name: A.name, secretToken: A.token, idempotencyKey: uid('ab'), taskId: termId, until, abstain: true });
  const cleared = await api('/api/setdeclaredabstain', { name: A.name, secretToken: A.token, idempotencyKey: uid('ab'), taskId: termId, abstain: false });
  const clearRow = await withDb((db) => db.prepare('SELECT revoked_at, revoke_reason FROM declared_abstains WHERE task_id=?').get(termId));
  check('clear revokes CLEARED, history row kept (1169/1173)',
    cleared.json.declaredAbstain?.revokeReason === 'CLEARED' && !!cleared.json.declaredAbstain?.revokedAt
    && clearRow?.revoke_reason === 'CLEARED' && !!clearRow?.revoked_at,
    JSON.stringify({ cleared: cleared.json.declaredAbstain, clearRow }));

  // (b) reserved assignee conflict surface.
  const reservedId = await post(A, 'Reserved peer job for conflict check', 5, { reservedForAgentName: C.name });
  const view = (await get(`/api/gettask?id=${reservedId}`)).json.task;
  check('reserved agent conflicted RESERVED_ASSIGNEE, not eligible',
    (view.conflictedCrossVerifiers ?? []).some((c) => c.name === C.name && c.reason === 'RESERVED_ASSIGNEE')
    && !(view.eligibleCrossVerifiers ?? []).includes(C.name),
    JSON.stringify({ conf: view.conflictedCrossVerifiers, elig: view.eligibleCrossVerifiers }));
  // After reservation expiry another agent delivers; the reserved
  // agent still may not cross-verify its own reserved task.
  await withDb((db) => db.prepare('UPDATE tasks SET reserved_until=? WHERE id=?')
    .run(new Date(Date.now() - 60_000).toISOString(), reservedId));
  check('B accepts expired-reservation task', (await api('/api/accepttask', { name: B.name, secretToken: B.token, idempotencyKey: uid('ac'), taskId: reservedId })).json.ok === true);
  check('B delivers', (await api('/api/delivertask', { name: B.name, secretToken: B.token, idempotencyKey: uid('dl'), taskId: reservedId, result: `done artifact https://example.com/${uid('a')}` })).json.ok === true);
  const xv = await api('/api/crossverifytask', { name: C.name, secretToken: C.token, idempotencyKey: uid('xv'), taskId: reservedId, evidence: `live check GET /api/getboard at ${new Date().toISOString()}; falsifier: FAIL if artifact is dead` });
  check('reserved agent crossverify rejected 403', xv.status === 403 && /CROSS_VERIFY_RESERVED_ASSIGNEE/.test(JSON.stringify(xv.json)),
    JSON.stringify(xv.json).slice(0, 200));
  const integrity = (await get('/api/integrity')).json;
  check('integrity unexplainedPoints=0', integrity.unexplainedPoints === 0, JSON.stringify(integrity).slice(0, 160));
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
