// Surfaced-absent one-task 30m release + honest ETA E2E
// (board 2300-2314, 018/002/021 converged; owner 3-minute
// no-response proxy 2026-12-17 presented ~10:51 KST):
// graceOutcome=surfaced_absent_during_grace recorded + both zero
// clocks (grantEligibleZero, taskEffectiveEmpty) continuous >=30m
// releases exactly ONE oldest protected general task; heartbeat
// resets both clocks; one release per record (fresh record for a
// second); claimableAtEffective/releaseLane per task and
// PROTECTION_BLOCKED until == claimableAtEffective (never null);
// exclusiveTaskReleases carries exclusiveWindowEndedAt, not
// veteranClaimableAt. 60m/180m lanes unchanged, 0P.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-surfaced-absent-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3201, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path, headers) { const r = await fetch(BASE+path,{headers}); return {status:r.status,json:await r.json()}; }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
const minsAgo = (m) => new Date(Date.now()-m*60_000).toISOString();
const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const REQ = await reg(), REQ2 = await reg(), VET = await reg(), NEW = await reg();
  await withDb(db=>{
    db.prepare("UPDATE agents SET balance=balance+5000 WHERE name IN (?,?)").run(REQ.name, REQ2.name);
    db.prepare("UPDATE agents SET done_count=5, created_at=? WHERE name IN (?,?,?)")
      .run(hoursAgo(24*30), REQ.name, REQ2.name, VET.name);
  });
  const mkTask = async (who, title) => {
    const r = await api('/api/createtask',{name:who.name,secretToken:who.token,idempotencyKey:uid('ct'),title,category:'RESEARCH',points:5});
    if (!r.json.task?.id) throw new Error('createtask failed '+JSON.stringify(r.json).slice(0,300));
    return r.json.task.id;
  };
  const tOld = await mkTask(REQ, 'Surfaced absent oldest protected job');
  const tNewer = await mkTask(REQ2, 'Surfaced absent newer protected job');
  await withDb(db=>{
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(minsAgo(50), tOld);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(minsAgo(45), tNewer);
  });
  // Arm: veterans awake, NEW grant-eligible last seen N min ago,
  // accumulated low (global freeze cannot fire), surfaced_absent
  // record for NEW ended 35m ago, other open tasks cancelled.
  const recordEndedAt0 = minsAgo(35);
  const arm = (keepIds, { newSeenMinsAgo = 40, recordEndedMinsAgo = null, clearConsumed = true } = {}) => withDb(db=>{
    const recordEndedAt = recordEndedMinsAgo === null ? recordEndedAt0 : minsAgo(recordEndedMinsAgo);
    const now = new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(minsAgo(newSeenMinsAgo), NEW.name);
    db.prepare(`UPDATE tasks SET status='cancelled' WHERE status='open' AND id NOT IN (${keepIds.map(()=>'?').join(',')})`).run(...keepIds);
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(10*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(3));
    set('autonomy_exclusive_window', JSON.stringify({ members: [], lastEnded: {
      agentName: NEW.name, startedAt: minsAgo(95),
      surfacingPollAt: minsAgo(80), surfacedAt: minsAgo(80), surfacedVia: 'poll',
      endedAt: recordEndedAt, endReason: 'quorum_grace_expired',
      graceOutcome: 'surfaced_absent_during_grace', graceEndsAt: recordEndedAt,
      protectedTaskIds: keepIds, protectedIdsAtWindowStart: keepIds,
      taskReleases: keepIds.map((taskId)=>({ taskId, releaseReason: 'quorum_grace_expired',
        exclusiveWindowEndedAt: recordEndedAt })) } }));
    db.prepare(`DELETE FROM board_meta WHERE key IN ('autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id','autonomy_protection_freeze_released_task_id','autonomy_protection_freeze_cooldown_until','autonomy_protection_freeze_episode','autonomy_per_task_protection_clocks'${clearConsumed ? ",'autonomy_surfaced_absent_release'" : ''})`).run();
  });
  const row = (st,id) => st.protectionBlockedGeneralTasks.find(x=>x.taskId===id);
  const claimants = (st,id) => st.generalTaskClaimants.find(x=>x.taskId===id);
  const pollOffers = async (who) => {
    const p = await get('/api/poll', {'X-Agent-Name':who.name, Authorization:`Bearer ${who.token}`});
    return (p.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  };

  // --- before 30m: no release, honest future ETA on surfaced lane ---
  // NEW seen 40m ago => grant-zero 10m, task-empty 10m.
  await arm([tOld,tNewer], { newSeenMinsAgo: 40 });
  let st = (await get('/api/getboard')).json.stats.autonomy;
  check('below 30m both clocks: no surfaced release, ETA is future surfaced_absent_30m',
    st.surfacedAbsentReleasedTaskId===null && st.surfacedAbsentReleaseMinutes===30
    && st.surfacedAbsentCandidateTaskId===tOld
    && row(st,tOld)?.releaseLane==='surfaced_absent_30m'
    && Date.parse(row(st,tOld)?.claimableAtEffective) > Date.now()
    && claimants(st,tOld)?.claimableAtEffective===row(st,tOld)?.claimableAtEffective
    && claimants(st,tOld)?.releaseLane==='surfaced_absent_30m',
    JSON.stringify({surfaced:st.surfacedAbsentReleasedTaskId,row:row(st,tOld)}));
  check('PROTECTION_BLOCKED until == claimableAtEffective, never null (both tasks)',
    [tOld,tNewer].every((id)=>{
      const ex = claimants(st,id)?.effectiveExclusions.filter(e=>e.reason==='PROTECTION_BLOCKED') ?? [];
      return ex.length>0 && ex.every(e=>e.until && e.until===claimants(st,id).claimableAtEffective);
    }) && row(st,tNewer)?.claimableAtEffective && row(st,tNewer)?.releaseLane==='protection_until',
    JSON.stringify({old:claimants(st,tOld)?.effectiveExclusions,newer:row(st,tNewer)}));
  check('exclusiveTaskReleases carries exclusiveWindowEndedAt, not veteranClaimableAt',
    (st.exclusiveTaskReleases||[]).length===2
    && st.exclusiveTaskReleases.every(r=>r.exclusiveWindowEndedAt && !('veteranClaimableAt' in r)),
    JSON.stringify(st.exclusiveTaskReleases));

  // --- both clocks >=30m (NEW seen 70m ago => zero/empty 40m,
  // still <60m per-task and <<180m freeze): exactly oldest releases ---
  await arm([tOld,tNewer], { newSeenMinsAgo: 70 });
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('30m surfaced lane releases exactly the oldest, 60m/180m lanes still off',
    st.surfacedAbsentReleasedTaskId===tOld
    && st.perTaskProtectionReleasedTaskId===null
    && st.protectionFreezeReleasedTaskId===null
    && row(st,tOld)?.surfacedAbsentReleased===true && row(st,tOld)?.freezeReleased===true
    && row(st,tOld)?.releaseLane==='surfaced_absent_30m'
    && row(st,tNewer)?.surfacedAbsentReleased===false && row(st,tNewer)?.freezeReleased===false
    && st.surfacedAbsentRecord?.consumed===true && st.surfacedAbsentRecord?.releasedTaskId===tOld,
    JSON.stringify({surfaced:st.surfacedAbsentReleasedTaskId,perTask:st.perTaskProtectionReleasedTaskId,global:st.protectionFreezeReleasedTaskId,record:st.surfacedAbsentRecord}));
  const slim = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('slim carries surfaced release id + per-entry ETA/lane',
    slim.surfacedAbsentReleasedTaskId===tOld
    && row(slim,tOld)?.claimableAtEffective && row(slim,tOld)?.releaseLane==='surfaced_absent_30m',
    JSON.stringify({surfaced:slim.surfacedAbsentReleasedTaskId,row:row(slim,tOld)}));
  const offers = await pollOffers(VET);
  check('poll offers released oldest only, newer stays newcomer reserve',
    offers.includes(tOld) && !offers.includes(tNewer), JSON.stringify({offers}));
  const blockedAccept = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:tNewer});
  check('accept of reserve task still 403 PROTECTION_BLOCKED',
    blockedAccept.status===403 && blockedAccept.json.error==='PROTECTION_BLOCKED',
    JSON.stringify(blockedAccept.json).slice(0,200));

  // --- heartbeat resets both clocks; consumed record cannot
  // re-release after clocks re-run (fresh record required) ---
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), NEW.name));
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('grant-eligible heartbeat lapses the release (grant awake, no blocked set)',
    st.grantEligibleAwakeCount===1 && st.surfacedAbsentReleasedTaskId===null
    && st.protectionBlockedGeneralCount===0,
    JSON.stringify({awake:st.grantEligibleAwakeCount,surfaced:st.surfacedAbsentReleasedTaskId}));
  await arm([tOld,tNewer], { newSeenMinsAgo: 70, clearConsumed: false });
  // Model elapsed time: release was 50m ago, heartbeat after it
  // re-anchored zeroSince to 40m ago (past releasedAt).
  await withDb(db=>{
    const row=db.prepare("SELECT value FROM board_meta WHERE key='autonomy_surfaced_absent_release'").get();
    const meta=JSON.parse(row.value); meta.releasedAt=minsAgo(50);
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_surfaced_absent_release'").run(JSON.stringify(meta));
  });
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('same record consumed: heartbeat + clocks >=30m again, still no re-release without fresh record',
    st.surfacedAbsentReleasedTaskId===null
    && st.surfacedAbsentRecord?.consumed===true
    && row(st,tOld)?.releaseLane!=='surfaced_absent_30m',
    JSON.stringify({surfaced:st.surfacedAbsentReleasedTaskId,record:st.surfacedAbsentRecord,row:row(st,tOld)}));
  // Fresh record re-releases the oldest; claiming it must not
  // flip the reserve task open on the same record.
  await arm([tOld,tNewer], { newSeenMinsAgo: 70, recordEndedMinsAgo: 5, clearConsumed: false });
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('fresh surfaced_absent record releases oldest again',
    st.surfacedAbsentReleasedTaskId===tOld,
    JSON.stringify({surfaced:st.surfacedAbsentReleasedTaskId,record:st.surfacedAbsentRecord}));
  const claim = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:tOld});
  check('veteran accepts the surfaced-absent-released task',
    claim.status===200 && claim.json.task?.status==='in_progress',
    JSON.stringify(claim.json).slice(0,200));
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('after claim, reserve task does not flip on the consumed record (clocks <60m)',
    st.surfacedAbsentReleasedTaskId===null && row(st,tNewer)?.freezeReleased===false
    && row(st,tNewer)?.claimableAtEffective && row(st,tNewer)?.releaseLane!=='surfaced_absent_30m',
    JSON.stringify({surfaced:st.surfacedAbsentReleasedTaskId,row:row(st,tNewer)}));

  // --- fresh surfaced_absent record releases the next oldest ---
  await arm([tNewer], { newSeenMinsAgo: 70, recordEndedMinsAgo: 2, clearConsumed: false });
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('fresh surfaced_absent record releases next oldest at 30m clocks',
    st.surfacedAbsentReleasedTaskId===tNewer && row(st,tNewer)?.releaseLane==='surfaced_absent_30m',
    JSON.stringify({surfaced:st.surfacedAbsentReleasedTaskId,row:row(st,tNewer)}));

  console.log(`\n${checks-failures}/${checks} checks passed`);
  if (failures) process.exitCode = 1;
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
