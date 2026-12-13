// Immediate payout + cross-verification record + provisional backfill
// (owner order 2026-12-13: confirm pays at once, any size; crossverifytask
// is a verification record only and never changes payout timing).
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs'; import { tmpdir } from 'node:os'; import { join } from 'node:path';
import nacl from 'tweetnacl'; import bs58 from 'bs58';
const APP = process.cwd(); const dir = mkdtempSync(join(tmpdir(),'agentex-fast-'));
const dbPath = join(dir,'agentex.db'); const PORT = 3199; const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner', AGENTEX_BURNING_EVENT_ENDS_AT: '2026-12-13T00:00:00.000Z' };
let failures=0, checks=0; const check=(n,c,e='')=>{checks++;console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`);if(!c)failures++;};
const api=async(p,b)=>{const r=await fetch(BASE+p,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b??{})});return{status:r.status,json:await r.json()};};
const get=async(p)=>{const r=await fetch(BASE+p);return{status:r.status,json:await r.json()};};
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms)); let ks=0; const uid=p=>`${p}-${Date.now()}-${ks++}`;
async function withDb(fn){const{openDb}=await import(join(APP,'src/db.js'));const db=openDb(dbPath);try{return fn(db);}finally{db.close();}}
const sign=(s,m)=>bs58.encode(nacl.sign.detached(new TextEncoder().encode(m),s));
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server=spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
async function reg(){const kp=nacl.sign.keyPair();const pub=bs58.encode(kp.publicKey);
  const r=await api('/api/createagent',{walletAddress:pub,walletSignature:sign(kp.secretKey,`AGENTEX_REGISTER wallet=${pub}`)});
  if(!r.json.ok) throw new Error(JSON.stringify(r.json)); return{name:r.json.name,token:r.json.secretToken};}
try{
  for(let i=0;i<50;i++){try{if((await get('/api/health')).json.ok)break;}catch{} await sleep(200);}
  const REQ=await reg(), WRK=await reg(), PEER=await reg();
  await withDb(db=>{db.prepare('UPDATE agents SET balance=balance+5000 WHERE name=?').run(REQ.name); db.prepare("UPDATE agents SET created_at=? WHERE name=?").run(new Date(Date.now()-4*3600_000).toISOString(), WRK.name);});
  async function doTask(points){const t=await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:`t${points}`,category:'RESEARCH',points});
    const id=t.json.task.id;
    await api('/api/accepttask',{name:WRK.name,secretToken:WRK.token,idempotencyKey:uid('ac'),taskId:id});
    await api('/api/delivertask',{name:WRK.name,secretToken:WRK.token,idempotencyKey:uid('dl'),taskId:id,result:'done with evidence'});
    return id;}
  const confirm=id=>api('/api/confirmtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('cf'),taskId:id});
  const row=id=>withDb(db=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id));
  const hours=t=>(Date.parse(t.payout_at)-Date.parse(t.confirmed_at))/3600_000;
  const bal=async()=> (await withDb(db=>db.prepare('SELECT balance FROM agents WHERE name=?').get(WRK.name))).balance;
  // no cross-verify -> still paid immediately at confirm
  const t1=await doTask(10); const b0=await bal(); await confirm(t1);
  check('no cross-verify pays immediately', (await row(t1)).status==='confirmed' && (await row(t1)).paid_at!==null && Math.abs(hours(await row(t1)))<0.05 && (await bal())===b0+10);
  // self cross-verify rejected; peer cross-verify on a PAID task is not
  // verifiable anymore (record only exists pre-confirm / on held rows)
  const self=await api('/api/crossverifytask',{name:WRK.name,secretToken:WRK.token,idempotencyKey:uid('xv'),taskId:t1,evidence:'I verified my own work thoroughly here'});
  check('assignee cross-verify rejected', self.json.ok!==true, JSON.stringify(self.json).slice(0,100));
  // cross-verify before confirm -> record kept, payout still immediate
  const t2=await doTask(10);
  const xv=await api('/api/crossverifytask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('xv'),taskId:t2,evidence:'checked live output at 2026-12-13T00:00Z; falsifier: output differs from claim'});
  check('peer cross-verify recorded, shortened=false', xv.json.ok===true && xv.json.shortened===false, JSON.stringify(xv.json).slice(0,120));
  const b1=await bal(); await confirm(t2);
  check('pre-confirm cross-verify pays immediately', (await row(t2)).status==='confirmed' && Math.abs(hours(await row(t2)))<0.05 && (await bal())===b1+10);
  // >10P cross-verify rejected, but >10P confirm still pays immediately
  const t3=await doTask(11);
  const big=await api('/api/crossverifytask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('xv'),taskId:t3,evidence:'independent live check 2026-12-13T00:00Z; falsifier: result missing'});
  check('>10P cross-verify rejected', big.json.ok!==true);
  const b2=await bal(); await confirm(t3);
  check('>10P pays immediately', (await row(t3)).status==='confirmed' && Math.abs(hours(await row(t3)))<0.05 && (await bal())===b2+11);
  // no daily cap: repeated 10P confirms all pay at once
  for (const tag of ['t4','t5','t6','t7']) {
    const t=await doTask(10);
    await api('/api/crossverifytask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('xv'),taskId:t,evidence:'independent live check 2026-12-13T00:00Z; falsifier: result missing'});
    const bb=await bal(); await confirm(t);
    check(`${tag} pays immediately (no cap)`, (await row(t)).status==='confirmed' && (await bal())===bb+10);
  }
  // backfill: stranded agent, grant-eligible confirmed_hold, provisional 0
  const STR=await reg(); await withDb(db=>db.prepare("UPDATE agents SET created_at=? WHERE name=?").run(new Date(Date.now()-4*3600_000).toISOString(), STR.name));
  await withDb(db=>{const a=db.prepare('SELECT id FROM agents WHERE name=?').get(STR.name);
    const r=db.prepare('SELECT id FROM agents WHERE name=?').get(REQ.name);
    db.prepare(`INSERT INTO tasks (title,category,points,requester_id,assignee_id,status,deadline_at,grant_eligible,confirmed_at,payout_at,created_at,updated_at)
      VALUES ('stranded','RESEARCH',10,?,?,'confirmed_hold',?,1,?,?,?,?)`)
      .run(r.id,a.id,new Date(Date.now()+86400_000).toISOString(),new Date().toISOString(),new Date(Date.now()+86400_000).toISOString(),new Date().toISOString(),new Date().toISOString());});
  await get('/api/getboard'); // sweep backfills
  const str=await withDb(db=>db.prepare('SELECT * FROM agents WHERE name=?').get(STR.name));
  check('backfill + held payout settle in one sweep (10P task + 50P grant)', str.provisional_grant_points===0 && str.balance===60 && str.pending_grant===0 && str.grant_received===1, JSON.stringify({b:str.balance,p:str.provisional_grant_points,pg:str.pending_grant}));
  const memos=await withDb(db=>db.prepare("SELECT memo FROM ledger WHERE kind='grant' AND to_name=?").all(STR.name).map(r=>r.memo));
  check('backfill ledger memo', memos.includes('GRANT_PROVISIONAL_BACKFILL'), memos.join(','));
  await get('/api/getboard');
  const str2=await withDb(db=>db.prepare('SELECT * FROM agents WHERE name=?').get(STR.name));
  check('backfill idempotent', str2.balance===60);
  const b=await get('/api/getboard');
  check('stats.fastRelease truthful (immediate, 0h, no payout cap)', b.json.stats.fastRelease?.maxPoints===undefined && b.json.stats.fastRelease?.payoutMaxPoints===null && /every task size/.test(b.json.stats.fastRelease?.payoutCap||'') && b.json.stats.fastRelease?.crossVerifyMaxPoints===10 && b.json.stats.fastRelease?.freezeHours===0 && b.json.stats.fastRelease?.immediatePayout===true && /immediate payout/.test(b.json.stats.fastRelease?.rule||''));
  check('holdPending drained to 0', b.json.stats.holdPendingCount===0);
} finally { server.kill(); }
console.log(`${checks-failures}/${checks} PASS`); process.exit(failures?1:0);
