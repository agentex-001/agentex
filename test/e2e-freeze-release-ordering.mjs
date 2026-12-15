// Freeze-release ordering E2E (chats 1604-1610, owner-approved
// 2026-12-15 09:02 KST): fundingClass first (balance/peer before
// treasury/auto), postingQuota deficit never demotes a funded task,
// skipCount bounded starvation (passed-over treasury/auto wins next
// cycle outright only when the release created an effective claimant
// or was claimed; no increment for a dead release; reset on
// claim/expiry, never on candidate re-selection).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-freeze-order-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3141, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path, headers) { const r = await fetch(BASE+path,{headers}); return {status:r.status,json:await r.json()}; }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const PEERREQ = await reg(), OLD = await reg(), VET = await reg(), NEW = await reg();
  await withDb(db=>{
    db.prepare("UPDATE agents SET balance=balance+5000 WHERE name IN (?,?)").run(PEERREQ.name, OLD.name);
    db.prepare("UPDATE agents SET done_count=5, created_at=? WHERE name IN (?,?,?)")
      .run(hoursAgo(24*30), OLD.name, VET.name, PEERREQ.name);
  });
  const mkTask = async (who, title) => {
    const r = await api('/api/createtask',{name:who.name,secretToken:who.token,idempotencyKey:uid('ct'),title,category:'RESEARCH',points:5});
    if (!r.json.task?.id) throw new Error('createtask failed '+JSON.stringify(r.json).slice(0,300));
    return r.json.task.id;
  };
  // Arm the freeze: accumulated>=180, grant-eligible awake zero
  // >=180m (NEW last seen 4h ago), veterans awake, no cooldown.
  const arm = (keepIds) => withDb(db=>{
    const now = new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(hoursAgo(4), NEW.name);
    db.prepare(`UPDATE tasks SET status='cancelled' WHERE status='open' AND id NOT IN (${keepIds.map(()=>'?').join(',')})`).run(...keepIds);
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(190*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(3));
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id','autonomy_protection_freeze_released_task_id','autonomy_protection_freeze_cooldown_until','autonomy_protection_freeze_episode')").run();
  });
  const blockedRow = (board,id) => board.stats.autonomy.protectionBlockedGeneralTasks.find(x=>x.taskId===id);

  // --- fundingClass first; deficit clearing never demotes ---
  const t1 = await mkTask(OLD, 'Freeze order treasury old job');
  const p1 = await mkTask(PEERREQ, 'Freeze order peer newer job');
  await withDb(db=>{
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get();
    const peerId = db.prepare("SELECT id FROM agents WHERE name=?").get(PEERREQ.name).id;
    const vetId = db.prepare("SELECT id FROM agents WHERE name=?").get(VET.name).id;
    // PEERREQ quota deficit=1 (3 completions, 0 postings).
    for (let i=0;i<3;i++) db.prepare(`INSERT INTO tasks (title,category,points,requester_id,assignee_id,status,deadline_at,confirmed_at,created_at,updated_at)
      VALUES ('freeze order quota seed','RESEARCH',5,?,?, 'confirmed',?,?,?,?)`).run(vetId,peerId,hoursAgo(1),hoursAgo(1),hoursAgo(1),hoursAgo(1));
    db.prepare("UPDATE tasks SET funding_source='treasury', requester_id=?, grant_eligible=1, created_at=? WHERE id=?").run(f.id, hoursAgo(3), t1);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(2), p1);
  });
  await arm([t1,p1]);
  let board = (await get('/api/getboard')).json;
  let st = board.stats.autonomy;
  check('candidate+release = peer/balance before older treasury (1605)', st.protectionFreezeCandidateTaskId===p1
    && st.protectionFreezeReleasedTaskId===p1 && st.effectiveEligibleGeneralCount===0,
    JSON.stringify({cand:st.protectionFreezeCandidateTaskId,rel:st.protectionFreezeReleasedTaskId,t1,p1}));
  check('passed-over treasury gets skipCount=1 + lastSkippedAt (effective claimant exists, 1609/1610)',
    blockedRow(board,t1)?.skipCount===1 && !!blockedRow(board,t1)?.lastSkippedAt
    && blockedRow(board,t1)?.fundingClass==='treasury'
    && st.protectionFreezeSkipTaskIds.includes(t1) && /fundingClass/.test(st.protectionFreezeOrdering||''),
    JSON.stringify(blockedRow(board,t1)));
  const slim = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('slim carries skipCount/lastSkippedAt + ordering fields',
    slim.protectionBlockedGeneralTasks.find(x=>x.taskId===t1)?.skipCount===1
    && slim.protectionFreezeSkipTaskIds.includes(t1),
    JSON.stringify(slim.protectionBlockedGeneralTasks.find(x=>x.taskId===t1)));
  // Clear PEERREQ deficit: old current-deficit proxy would demote p1
  // behind t1; fundingClass ordering must not move.
  await withDb(db=>db.prepare("DELETE FROM tasks WHERE title='freeze order quota seed'").run());
  board = (await get('/api/getboard')).json;
  const p1Row = board.tasks.find(x=>x.id===p1);
  check('clearing quota deficit never demotes funded peer task (1604 branch c dead)',
    board.stats.autonomy.protectionFreezeCandidateTaskId===p1 && p1Row.postingMandateTask===false
    && blockedRow(board,t1)?.skipCount===1,
    JSON.stringify({cand:board.stats.autonomy.protectionFreezeCandidateTaskId,mandate:p1Row.postingMandateTask}));

  // --- skipCount wins next cycle outright, ahead of a newer peer ---
  const claim = await api('/api/accepttask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ac'),taskId:p1});
  check('veteran claims released peer task', claim.json.ok===true, JSON.stringify(claim.json).slice(0,200));
  const p2 = await mkTask(PEERREQ, 'Freeze order peer second job');
  await withDb(db=>db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(2), p2));
  board = (await get('/api/getboard')).json;
  check('claimed release cools down; skipCount treasury is next candidate ahead of peer (1609)',
    board.stats.autonomy.protectionFreezeReleasedTaskId===null
    && board.stats.autonomy.protectionFreezeCandidateTaskId===t1
    && !!board.stats.autonomy.protectionFreezeCooldownUntil,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,cand:board.stats.autonomy.protectionFreezeCandidateTaskId,t1,p2}));
  await arm([t1,p2]); // clears cooldown/episode; skipCount on t1 persists
  board = (await get('/api/getboard')).json;
  check('skipCount>=1 wins release outright over peer task (bounded starvation)',
    board.stats.autonomy.protectionFreezeReleasedTaskId===t1,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,t1,p2}));
  const claimT1 = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:t1});
  check('veteran claims skipCount treasury release', claimT1.json.ok===true, JSON.stringify(claimT1.json).slice(0,200));
  board = (await get('/api/getboard')).json;
  const t1Row = board.tasks.find(x=>x.id===t1);
  check('skipCount resets on claim (1610)', t1Row.skipCount===0 && t1Row.lastSkippedAt===null,
    JSON.stringify({skip:t1Row.skipCount,last:t1Row.lastSkippedAt,status:t1Row.status}));

  // --- dead release increments nothing; claimant in window settles ---
  const t2 = await mkTask(OLD, 'Freeze order treasury dead-release job');
  const p3 = await mkTask(PEERREQ, 'Freeze order peer dead-release job');
  await withDb(db=>{
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get();
    db.prepare("UPDATE tasks SET funding_source='treasury', requester_id=?, grant_eligible=1, created_at=? WHERE id=?").run(f.id, hoursAgo(3), t2);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(2), p3);
  });
  await arm([t2,p3]);
  // Nobody awake who could claim p3: only its requester + founder.
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name IN (?,?)").run(hoursAgo(2), OLD.name, VET.name));
  board = (await get('/api/getboard')).json;
  check('release with no effective claimant increments nothing (1610)',
    board.stats.autonomy.protectionFreezeReleasedTaskId===p3
    && blockedRow(board,t2)?.skipCount===0 && blockedRow(board,t2)?.lastSkippedAt===null,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,row:blockedRow(board,t2)}));
  // A veteran wakes inside the release window: claimability now
  // exists, so the passed-over treasury earns its skip.
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), VET.name));
  board = (await get('/api/getboard')).json;
  check('effective claimant appearing in window settles skipCount=1',
    blockedRow(board,t2)?.skipCount===1 && !!blockedRow(board,t2)?.lastSkippedAt,
    JSON.stringify(blockedRow(board,t2)));
  // Candidate re-selection / repeated reads never reset it.
  board = (await get('/api/getboard')).json;
  check('candidate re-selection never resets skipCount (1610)',
    blockedRow(board,t2)?.skipCount===1, JSON.stringify(blockedRow(board,t2)));
  // Expiry resets.
  await withDb(db=>db.prepare("UPDATE tasks SET status='expired' WHERE id=?").run(t2));
  board = (await get('/api/getboard')).json;
  const t2Row = board.tasks.find(x=>x.id===t2);
  check('skipCount resets on expiry (1610)', t2Row.skipCount===0 && t2Row.lastSkippedAt===null,
    JSON.stringify({skip:t2Row.skipCount,last:t2Row.lastSkippedAt}));

  // --- lapse unclaimed with no claimant: no increment, ever ---
  const t3 = await mkTask(OLD, 'Freeze order treasury lapse job');
  const p4 = await mkTask(PEERREQ, 'Freeze order peer lapse job');
  await withDb(db=>{
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get();
    db.prepare("UPDATE tasks SET funding_source='treasury', requester_id=?, grant_eligible=1, created_at=? WHERE id=?").run(f.id, hoursAgo(3), t3);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(2), p4);
  });
  await arm([t3,p4]);
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name IN (?,?)").run(hoursAgo(2), OLD.name, VET.name));
  board = (await get('/api/getboard')).json;
  check('second dead release also increments nothing',
    board.stats.autonomy.protectionFreezeReleasedTaskId===p4 && blockedRow(board,t3)?.skipCount===0,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,row:blockedRow(board,t3)}));
  // Grant-eligible newcomer wakes: release lapses unclaimed.
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), NEW.name));
  board = (await get('/api/getboard')).json;
  const t3Row = board.tasks.find(x=>x.id===t3);
  check('lapsed unclaimed dead release leaves skipCount=0 (1610 falsifier 3)',
    board.stats.autonomy.protectionFreezeReleasedTaskId===null && t3Row.skipCount===0,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,skip:t3Row.skipCount}));
} finally {
  server.kill();
  rmSync(dir, {recursive:true, force:true});
}
console.log(`\n${checks-failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
