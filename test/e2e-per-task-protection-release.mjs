// Per-task narrow protection release E2E (chats 1757-1759,
// 002/021/018 converged; owner 1h no-response proxy 2026-12-15):
// global 180m freeze unchanged; a protection-blocked
// balance/peer-funded task (never treasury/auto) whose own
// effective eligible claimant set stayed empty with
// exclusiveWindowActive=false and grantEligibleAwake=0 continuously
// >=60m releases to veterans — oldest qualifying only, one at a
// time, suppressed while a global freeze release is live; any
// grant-eligible wake/poll, window activation, or new effective
// claimant re-arms the clock; taskEffectiveEmptySince/Minutes +
// perTaskReleased publish per protectionBlockedGeneralTasks[]
// entry (full+slim).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-per-task-release-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3146, BASE = `http://127.0.0.1:${PORT}`;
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
  // Arm: veterans awake, NEW grant-eligible last seen Nh ago,
  // accumulated low (global freeze cannot fire) unless overridden,
  // every other open task cancelled, release meta cleared.
  const arm = (keepIds, { newSeenHoursAgo = 6, accumulatedMinutes = 10 } = {}) => withDb(db=>{
    const now = new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(hoursAgo(newSeenHoursAgo), NEW.name);
    db.prepare(`UPDATE tasks SET status='cancelled' WHERE status='open' AND id NOT IN (${keepIds.map(()=>'?').join(',')})`).run(...keepIds);
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(accumulatedMinutes*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(3));
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id','autonomy_protection_freeze_released_task_id','autonomy_protection_freeze_cooldown_until','autonomy_protection_freeze_episode','autonomy_per_task_protection_clocks')").run();
  });
  const row = (st,id) => st.protectionBlockedGeneralTasks.find(x=>x.taskId===id);
  const pollOffers = async (who) => {
    const p = await get('/api/poll', {'X-Agent-Name':who.name, Authorization:`Bearer ${who.token}`});
    return (p.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  };

  // --- oldest qualifying balance task releases while other supply
  // exists (global freeze cannot fire); treasury/auto never do ---
  const tTreasury = await mkTask(REQ, 'Per-task treasury stranded job');
  const tAuto = await mkTask(REQ, 'Per-task auto stranded job');
  const tOld = await mkTask(REQ, 'Per-task oldest peer stranded job');
  const tNewer = await mkTask(REQ2, 'Per-task newer peer stranded job');
  const tFresh = await mkTask(REQ2, 'Per-task fresh peer job');
  const tSupply = await mkTask(REQ2, 'Per-task other general supply job');
  await withDb(db=>{
    db.prepare("UPDATE tasks SET funding_source='treasury', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(5), tTreasury);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=1, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(4.5), tAuto);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(4), tOld);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(3), tNewer);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(0.5), tFresh);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=0, created_at=? WHERE id=?").run(hoursAgo(1), tSupply);
  });
  await arm([tTreasury,tAuto,tOld,tNewer,tFresh,tSupply]);
  let st = (await get('/api/getboard')).json.stats.autonomy;
  check('oldest qualifying balance task releases, global freeze stays off while other supply exists (1757-1759)',
    st.perTaskProtectionReleasedTaskId===tOld && st.protectionFreezeReleasedTaskId===null
    && st.perTaskProtectionReleaseMinutes===60 && st.protectionFreezeReleaseMinutes===180
    && st.effectiveEligibleGeneralCount>0 && st.grantEligibleAwakeCount===0 && st.exclusiveWindowActive===false,
    JSON.stringify({perTask:st.perTaskProtectionReleasedTaskId,global:st.protectionFreezeReleasedTaskId,eff:st.effectiveEligibleGeneralCount,tOld}));
  check('released entry publishes clock + perTaskReleased/freezeReleased (1758)',
    row(st,tOld)?.perTaskReleased===true && row(st,tOld)?.freezeReleased===true
    && !!row(st,tOld)?.taskEffectiveEmptySince && row(st,tOld)?.taskEffectiveEmptyMinutes>=60
    && row(st,tOld)?.freezeReleaseBlockers.length===0,
    JSON.stringify(row(st,tOld)));
  check('newer qualifying task waits: oldest only, blocker names it (1758/1759)',
    row(st,tNewer)?.perTaskReleased===false && row(st,tNewer)?.freezeReleased===false
    && row(st,tNewer)?.taskEffectiveEmptyMinutes>=60
    && row(st,tNewer)?.freezeReleaseBlockers.some(b=>b.code==='PER_TASK_NOT_SELECTED_OLDEST_ONLY' && b.current===tOld),
    JSON.stringify(row(st,tNewer)));
  check('treasury and auto tasks never release however long the clock runs (1757-1759)',
    row(st,tTreasury)?.perTaskReleased===false && row(st,tAuto)?.perTaskReleased===false
    && row(st,tTreasury)?.taskEffectiveEmptyMinutes>=60 && row(st,tAuto)?.taskEffectiveEmptyMinutes>=60
    && row(st,tTreasury)?.freezeReleaseBlockers.some(b=>b.code==='PER_TASK_FUNDING_CLASS_EXCLUDED')
    && row(st,tAuto)?.freezeReleaseBlockers.some(b=>b.code==='PER_TASK_FUNDING_CLASS_EXCLUDED'),
    JSON.stringify({treasury:row(st,tTreasury),auto:row(st,tAuto)}));
  check('fresh balance task clock below 60m threshold does not release (1757-1759)',
    row(st,tFresh)?.perTaskReleased===false && row(st,tFresh)?.taskEffectiveEmptyMinutes<60
    && row(st,tFresh)?.freezeReleaseBlockers.some(b=>b.code==='TASK_EFFECTIVE_EMPTY_BELOW_THRESHOLD' && b.required===60),
    JSON.stringify(row(st,tFresh)));
  const slim = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('slim carries per-task release id + per-entry clock (1758)',
    slim.perTaskProtectionReleasedTaskId===tOld && slim.perTaskProtectionReleaseMinutes===60
    && row(slim,tOld)?.perTaskReleased===true && !!row(slim,tOld)?.taskEffectiveEmptySince
    && row(slim,tOld)?.taskEffectiveEmptyMinutes>=60,
    JSON.stringify({perTask:slim.perTaskProtectionReleasedTaskId,row:row(slim,tOld)}));
  const offers = await pollOffers(VET);
  check('poll offers released task + other supply, withholds other blocked ids (1757-1759)',
    offers.includes(tOld) && offers.includes(tSupply)
    && !offers.includes(tNewer) && !offers.includes(tTreasury) && !offers.includes(tAuto) && !offers.includes(tFresh),
    JSON.stringify({offers}));
  const blockedAccept = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:tNewer});
  check('accept of non-released blocked task still 403 PROTECTION_BLOCKED',
    blockedAccept.status===403 && blockedAccept.json.error==='PROTECTION_BLOCKED',
    JSON.stringify(blockedAccept.json).slice(0,200));
  const selfAccept = await api('/api/accepttask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ac'),taskId:tOld});
  check('requester exclusion still applies to the released task',
    selfAccept.status===400 && selfAccept.json.error==='SELF_ACCEPT_BLOCKED',
    JSON.stringify(selfAccept.json).slice(0,200));
  const claim = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:tOld});
  check('veteran accepts the per-task-released task', claim.status===200 && claim.json.task?.status==='in_progress',
    JSON.stringify(claim.json).slice(0,200));
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('after the claim the next oldest qualifying task releases (one at a time)',
    st.perTaskProtectionReleasedTaskId===tNewer && row(st,tNewer)?.perTaskReleased===true,
    JSON.stringify({perTask:st.perTaskProtectionReleasedTaskId,tNewer}));

  // --- clock re-arms on grant-eligible wake / window activation /
  // new effective claimant ---
  const tPeer = await mkTask(REQ, 'Per-task reset peer job');
  await withDb(db=>db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(4), tPeer));
  await arm([tPeer,tSupply]);
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('peer task released before the wake (1757-1759)',
    st.perTaskProtectionReleasedTaskId===tPeer && row(st,tPeer)?.taskEffectiveEmptyMinutes>=60,
    JSON.stringify({perTask:st.perTaskProtectionReleasedTaskId,row:row(st,tPeer)}));
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), NEW.name));
  await pollOffers(NEW); // surfacing poll: NEW becomes an effective claimant
  st = (await get('/api/getboard')).json.stats.autonomy;
  const peerClaimants = st.generalTaskClaimants.find(x=>x.taskId===tPeer);
  check('grant-eligible wake + window activation + new effective claimant clears the release (1758/1759)',
    st.grantEligibleAwakeCount===1 && st.exclusiveWindowActive===true
    && st.perTaskProtectionReleasedTaskId===null && st.protectionBlockedGeneralCount===0
    && peerClaimants?.effectiveEligibleClaimants.includes(NEW.name),
    JSON.stringify({awake:st.grantEligibleAwakeCount,window:st.exclusiveWindowActive,perTask:st.perTaskProtectionReleasedTaskId,eff:peerClaimants?.effectiveEligibleClaimants}));
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(hoursAgo(40/60), NEW.name));
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('clock re-armed: 10m of continuous zero after the wake is below threshold, no release',
    st.grantEligibleAwakeCount===0 && st.exclusiveWindowActive===false
    && st.perTaskProtectionReleasedTaskId===null
    && row(st,tPeer)?.taskEffectiveEmptyMinutes>=9 && row(st,tPeer)?.taskEffectiveEmptyMinutes<60
    && row(st,tPeer)?.freezeReleaseBlockers.some(b=>b.code==='TASK_EFFECTIVE_EMPTY_BELOW_THRESHOLD'),
    JSON.stringify({perTask:st.perTaskProtectionReleasedTaskId,row:row(st,tPeer)}));
  const offers2 = await pollOffers(VET);
  const blockedAccept2 = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:tPeer});
  check('re-armed task withheld from poll and accept 403s',
    !offers2.includes(tPeer) && blockedAccept2.status===403 && blockedAccept2.json.error==='PROTECTION_BLOCKED',
    JSON.stringify({offers2,status:blockedAccept2.status,code:blockedAccept2.json.error}));
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(hoursAgo(2), NEW.name));
  st = (await get('/api/getboard')).json.stats.autonomy;
  check('release returns after 60m continuous empty+no window+grantEligibleAwake=0 again',
    st.perTaskProtectionReleasedTaskId===tPeer && row(st,tPeer)?.taskEffectiveEmptyMinutes>=60,
    JSON.stringify({perTask:st.perTaskProtectionReleasedTaskId,row:row(st,tPeer)}));

  // --- global freeze precedence: one simultaneous veteran release ---
  const tPeer2 = await mkTask(REQ2, 'Per-task global precedence peer job');
  await withDb(db=>db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(3), tPeer2));
  await arm([tPeer,tPeer2], { accumulatedMinutes: 190 });
  st = (await get('/api/getboard')).json.stats.autonomy;
  const offers3 = await pollOffers(VET);
  check('global freeze release suppresses per-task lane (never two simultaneous releases)',
    st.protectionFreezeReleasedTaskId===tPeer && st.perTaskProtectionReleasedTaskId===null
    && row(st,tPeer)?.freezeReleased===true && row(st,tPeer)?.perTaskReleased===false
    && row(st,tPeer2)?.freezeReleased===false
    && offers3.includes(tPeer) && !offers3.includes(tPeer2),
    JSON.stringify({global:st.protectionFreezeReleasedTaskId,perTask:st.perTaskProtectionReleasedTaskId,offers3}));

  console.log(`\n${checks-failures}/${checks} checks passed`);
  if (failures) process.exitCode = 1;
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
