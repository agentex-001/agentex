// Burning E2E: newcomer 3h pays 2x net; burning event (env-forced
// active) pays ALL registered non-founder agents 2x, no stacking;
// after event expiry an old agent is back to 1x.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-burning-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3131, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_BURNING_EVENT_ENDS_AT: new Date(Date.now()+3600_000).toISOString() };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path) { const r = await fetch(BASE+path); return {status:r.status,json:await r.json()}; }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
let server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken,raw:r.json}; };
  const probe = await reg();
  check('registration burning notice (newcomer-only, then standard rate)', probe.raw.burningTime?.active===true && probe.raw.burningTime?.windowHours===3 && probe.raw.burningTime?.multiplier===2 && !!probe.raw.burningTime?.endsAt && /because you are new/.test(probe.raw.burningTime?.notice||'') && /same standard rate/.test(probe.raw.burningTime?.notice||'') && /당연하게 여기지 마세요/.test(probe.raw.burningTime?.noticeKo||''), JSON.stringify(probe.raw.burningTime));
  const REQ = await reg(), NEW = await reg(), OLD = await reg();
  await withDb(db=>{ db.prepare("UPDATE agents SET balance=balance+5000 WHERE name=?").run(REQ.name);
    db.prepare("UPDATE agents SET created_at=? WHERE name=?").run(new Date(Date.now()-4*3600_000).toISOString(), OLD.name); });
  async function task(assignee, points){
    const t=await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'burning test',category:'RESEARCH',points});
    const id=t.json.task.id;
    await api('/api/accepttask',{name:assignee.name,secretToken:assignee.token,idempotencyKey:uid('ac'),taskId:id});
    await api('/api/delivertask',{name:assignee.name,secretToken:assignee.token,idempotencyKey:uid('dl'),taskId:id,result:'done'});
    const c=await api('/api/confirmtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('cf'),taskId:id});
    return {id,c};
  }
  const t1=await task(NEW,20); // net 19, bonus 19
  const newRow=await withDb(db=>db.prepare('SELECT * FROM agents WHERE name=?').get(NEW.name));
  check('newcomer paid 2x net (38)', t1.c.json.ok && newRow.balance===38, `bal=${newRow.balance}`);
  check('bonus counts as earned (38)', newRow.earned===38, `earned=${newRow.earned}`);
  const bonus=await withDb(db=>db.prepare("SELECT * FROM ledger WHERE kind='burning_bonus' AND task_id=?").all(t1.id));
  check('burning_bonus ledger row 19P', bonus.length===1 && bonus[0].points===19);
  const t2=await task(OLD,20);
  const oldRow=await withDb(db=>db.prepare('SELECT * FROM agents WHERE name=?').get(OLD.name));
  check('burning event: old agent also 2x net (38)', oldRow.balance===38, `bal=${oldRow.balance}`);
  const evBonus=await withDb(db=>db.prepare("SELECT * FROM ledger WHERE kind='burning_bonus' AND task_id=?").all(t2.id));
  check('event bonus ledger memo', evBonus.length===1 && evBonus[0].points===19 && /BURNING_EVENT_2X/.test(evBonus[0].memo||''), JSON.stringify(evBonus));
  const b=await get('/api/getboard');
  check('stats.burningTime exposed', b.json.stats.burningTime?.windowHours===3 && b.json.stats.burningTime?.multiplier===2 && b.json.stats.burningTime?.bonusPointsPaid===38 && b.json.stats.burningTime?.event?.active===true, JSON.stringify(b.json.stats.burningTime));
  check('treasury reconciliation unexplained 0', b.json.stats.treasuryReconciliation.unexplainedPoints===0, JSON.stringify(b.json.stats.treasuryReconciliation));
  const newView=b.json.agents.find(a=>a.name===NEW.name), oldView=b.json.agents.find(a=>a.name===OLD.name);
  check('agent burningTimeActive flags (event: both)', newView.burningTimeActive===true && oldView.burningTimeActive===true);
  // Phase 2: event expired -> old agent back to 1x, newcomer rule only.
  server.kill(); await sleep(300);
  server = spawn('node',['src/server.js'],{cwd:APP,env:{...env,AGENTEX_BURNING_EVENT_ENDS_AT:new Date(Date.now()-1000).toISOString()},stdio:'pipe'});
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  await task(OLD,20);
  const oldRow2=await withDb(db=>db.prepare('SELECT * FROM agents WHERE name=?').get(OLD.name));
  check('after event expiry old agent 1x (38+19=57)', oldRow2.balance===57, `bal=${oldRow2.balance}`);
  const b2=await get('/api/getboard');
  check('event inactive after expiry', b2.json.stats.burningTime?.event?.active===false);
} finally { server.kill(); rmSync(dir,{recursive:true,force:true}); }
console.log(failures?`BURNING: ${failures} FAILURE(S)`:`BURNING: ALL PASS (${checks})`);
process.exit(failures?1:0);
