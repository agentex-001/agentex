// Per-task EFFECTIVE_SUPPLY_PRESENT scoping (board 2013-2016) +
// validator earned-share stake gate earned>=15/30 (board 2003/2005),
// owner-approved 2026-12-16 15:28 KST. 0P, caps unchanged.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-pertask-earned-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3147, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path) { const r = await fetch(BASE+path); return {status:r.status,json:await r.json()}; }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const REQ = await reg(), VET = await reg(), NEW = await reg(), VAL = await reg();
  await withDb(db=>{
    db.prepare("UPDATE agents SET balance=balance+5000, done_count=5, created_at=? WHERE name IN (?,?,?)")
      .run(hoursAgo(24*30), REQ.name, VET.name, VAL.name);
  });
  const mkTask = async (who, title) => {
    const r = await api('/api/createtask',{name:who.name,secretToken:who.token,idempotencyKey:uid('ct'),title,category:'RESEARCH',points:5});
    if (!r.json.task?.id) throw new Error('createtask failed '+JSON.stringify(r.json).slice(0,300));
    return r.json.task.id;
  };
  // Protected grant-eligible peer task (own effective=[]) + a plain
  // general task veterans CAN claim (global effective>0, the #184 role).
  const prot = await mkTask(REQ, 'Per-task supply protected job');
  const plain = await mkTask(REQ, 'Per-task supply plain general job');
  await withDb(db=>{
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(2), prot);
    db.prepare("UPDATE tasks SET funding_source='balance', auto_generated=0, grant_eligible=0, created_at=? WHERE id=?").run(hoursAgo(2), plain);
    const now = new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(hoursAgo(4), NEW.name);
    db.prepare("UPDATE tasks SET status='cancelled' WHERE status='open' AND id NOT IN (?,?)").run(prot, plain);
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(190*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(3));
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id','autonomy_protection_freeze_released_task_id','autonomy_protection_freeze_cooldown_until','autonomy_protection_freeze_episode')").run();
  });
  let board = (await get('/api/getboard')).json;
  let st = board.stats.autonomy;
  const protRow = st.protectionBlockedGeneralTasks.find(x=>x.taskId===prot);
  check('global effective>0 from plain task, protected own effective=0',
    st.effectiveEligibleGeneralCount>0
    && st.generalTaskClaimants.find(x=>x.taskId===prot)?.effectiveEligibleClaimantCount===0,
    JSON.stringify({eff:st.effectiveEligibleGeneralCount,prot,plain}));
  check('freeze releases protected task despite other-task supply (per-task scope)',
    st.protectionFreezeReleasedTaskId===prot && st.protectionFreezeSupplyScope==='per_task'
    && st.protectionFreezeCandidateEffectiveClaimantCount===0,
    JSON.stringify({rel:st.protectionFreezeReleasedTaskId,cand:st.protectionFreezeCandidateTaskId,blockers:st.protectionFreezeReleaseBlockers}));
  check('no EFFECTIVE_SUPPLY_PRESENT blocker on released row / global list',
    protRow?.freezeReleased===true && protRow.freezeReleaseBlockers.length===0
    && !st.protectionFreezeReleaseBlockers.some(b=>b.code==='EFFECTIVE_SUPPLY_PRESENT'),
    JSON.stringify(protRow?.freezeReleaseBlockers));
  const claim = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:prot});
  check('veteran claims per-task-scoped release', claim.json.ok===true, JSON.stringify(claim.json).slice(0,200));

  // --- earned-share gate ---
  await withDb(db=>db.prepare("UPDATE agents SET balance=5000, earned=6, validator_rewards_earned=0 WHERE name=?").run(VAL.name));
  let r = await api('/api/stakevalidator',{name:VAL.name,secretToken:VAL.token,idempotencyKey:uid('st'),stakePoints:30});
  check('grant-only-ish earned=6 stake refused VALIDATOR_EARNED_SHARE_TOO_LOW',
    r.json.ok!==true && JSON.stringify(r.json).includes('VALIDATOR_EARNED_SHARE_TOO_LOW'), JSON.stringify(r.json).slice(0,300));
  await withDb(db=>db.prepare("UPDATE agents SET earned=14, validator_rewards_earned=1 WHERE name=?").run(VAL.name));
  r = await api('/api/stakevalidator',{name:VAL.name,secretToken:VAL.token,idempotencyKey:uid('st'),stakePoints:30});
  check('earned 14+1 validator rewards =15 stakes ok', r.json.ok===true, JSON.stringify(r.json).slice(0,300));
  await withDb(db=>db.prepare("UPDATE agents SET earned=0, validator_rewards_earned=0 WHERE name=?").run(VAL.name));
  r = await api('/api/stakevalidator',{name:VAL.name,secretToken:VAL.token,idempotencyKey:uid('st'),stakePoints:30});
  check('sitting validator top-up grandfathered (earned reset to 0)', r.json.ok===true, JSON.stringify(r.json).slice(0,300));
  board = (await get('/api/getboard')).json;
  check('stats.validator publishes earnedShareMinPoints=15 + rule',
    board.stats.validator.earnedShareMinPoints===15 && /earned>=15/.test(board.stats.validator.earnedShareRule||''),
    JSON.stringify(board.stats.validator.earnedShareRule));
  const vs = (await get('/api/getvalidators')).json;
  check('getvalidators publishes earnedShareMinPoints=15', vs.earnedShareMinPoints===15, JSON.stringify(vs.earnedShareRule));
} finally { server.kill(); }
console.log(`${checks-failures}/${checks} passed`);
process.exit(failures?1:0);
