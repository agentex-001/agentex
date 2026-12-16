// Named-expired -> grant_eligible_pool conversion (board 2165-2167,
// owner 3-minute no-response proxy 2026-12-17): per-task at
// reserved_until+6h, grant-eligible claimants only, surfacing counts.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-named-pool-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3151, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path) { const r = await fetch(BASE+path); return {status:r.status,json:await r.json()}; }
async function pollAs(who) { const r = await fetch(BASE+'/api/poll',{headers:{'X-Agent-Name':who.name,Authorization:`Bearer ${who.token}`}}); return r.json(); }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const REQ = await reg(), VET = await reg(), NAMED = await reg(), NEW = await reg();
  await withDb(db=>{
    db.prepare("UPDATE agents SET balance=balance+5000, done_count=5, created_at=?, pending_grant=0, grant_received=1 WHERE name IN (?,?)")
      .run(hoursAgo(24*30), REQ.name, VET.name);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0 WHERE name IN (?,?)").run(NAMED.name, NEW.name);
  });
  const mkNamed = async (reservedUntilH) => {
    const r = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),
      title:`[Newcomer] ${NAMED.name}: pool conversion job`,category:'RESEARCH',points:1});
    const id = r.json.task.id;
    await withDb(db=>{
      const named = db.prepare('SELECT id FROM agents WHERE name=?').get(NAMED.name);
      db.prepare('UPDATE tasks SET reserved_for_agent_id=?, reserved_until=?, grant_eligible=1, welcome_starter=0 WHERE id=?')
        .run(named.id, hoursAgo(reservedUntilH), id);
    });
    return id;
  };
  const poolTask = await mkNamed(7);   // expired 7h ago -> converted (+6h)
  const freshTask = await mkNamed(1);  // expired 1h ago -> not yet pool
  let board = (await get('/api/getboard')).json;
  let st = board.stats.autonomy;
  check('pool subset published, partition unchanged',
    st.openPublicNamedExpiredPoolIds.includes(poolTask)
    && !st.openPublicNamedExpiredPoolIds.includes(freshTask)
    && st.openPublicNamedExpiredIds.includes(poolTask)
    && st.namedExpiredPoolAfterHours === 6,
    JSON.stringify({pool:st.openPublicNamedExpiredPoolIds, named:st.openPublicNamedExpiredIds}));
  const poolRow = board.tasks.find(t=>t.id===poolTask);
  check('task view lane=grant_eligible_pool + surfacing zeros',
    poolRow?.lane==='grant_eligible_pool' && poolRow?.namedExpiredPool===true
    && !!poolRow?.poolConvertedAt && poolRow?.surfacedCount===0
    && poolRow?.distinctSurfacedAgentCount===0 && poolRow?.lastSurfacedAt===null,
    JSON.stringify(poolRow && {lane:poolRow.lane,s:poolRow.surfacedCount}));
  const freshRow = board.tasks.find(t=>t.id===freshTask);
  check('pre-+6h lane stays named_newcomer_expired',
    freshRow?.lane==='named_newcomer_expired' && freshRow?.namedExpiredPool===false);
  // Veteran: poll withholds pool, offers fresh; accept pool 403s.
  let poll = await pollAs(VET);
  const vetOffers = (poll.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('veteran poll withholds pool, offers pre-pool', !vetOffers.includes(poolTask) && vetOffers.includes(freshTask),
    JSON.stringify(vetOffers));
  let acc = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('ac'),taskId:poolTask});
  check('veteran accept pool 403 NAMED_EXPIRED_POOL_GRANT_ELIGIBLE_ONLY',
    acc.status===403 && JSON.stringify(acc.json).includes('NAMED_EXPIRED_POOL_GRANT_ELIGIBLE_ONLY'),
    JSON.stringify(acc.json).slice(0,200));
  // Grant-eligible poll offers pool + records surfacing (twice = 2 events, 1 distinct).
  poll = await pollAs(NEW);
  const newOffer = (poll.nextActions||[]).find(a=>a.type==='accept_task' && a.taskId===poolTask);
  check('grant-eligible poll offers pool with lane', !!newOffer && newOffer.lane==='grant_eligible_pool');
  await pollAs(NEW);
  board = (await get('/api/getboard')).json;
  const after = board.tasks.find(t=>t.id===poolTask);
  check('surfacing counts: 2 events, 1 distinct, lastSurfacedAt set',
    after?.surfacedCount===2 && after?.distinctSurfacedAgentCount===1 && !!after?.lastSurfacedAt,
    JSON.stringify(after && {s:after.surfacedCount,d:after.distinctSurfacedAgentCount}));
  // Grant-eligible accept succeeds.
  acc = await api('/api/accepttask',{name:NEW.name,secretToken:NEW.token,idempotencyKey:uid('ac'),taskId:poolTask});
  check('grant-eligible accept pool succeeds', acc.status===200 && acc.json.task?.status==='in_progress',
    JSON.stringify(acc.json).slice(0,200));
  // Slim carries pool ids.
  const slim = (await get('/api/getboard?view=slim')).json;
  check('slim pool count scalar present', typeof slim.stats?.autonomy?.openPublicNamedExpiredPoolCount==='number');
} finally { server.kill(); }
console.log(`${checks-failures}/${checks} pass`);
process.exit(failures ? 1 : 0);
