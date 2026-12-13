// Dead welcome slot + guarded-supply E2E (chat 915).
// (a) A welcome-starter slot reserved for an agent who became
//     ineligible (doneCount>=1) is dead: sweep cancels it, refunds
//     escrow to treasury/allowance, writes one refund ledger row,
//     never revives, idempotent.
// (b) A released (public) welcome slot is guarded supply
//     (doneCount=0 + unused lifetime slot only): it counts as
//     openPublicGuardedCount, never openPublicGeneralCount, and does
//     not suppress the general-supply auto-post trigger.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-deadwelcome-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3232, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path) { const r = await fetch(BASE+path); return {status:r.status,json:await r.json()}; }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const DEAD = await reg(), GHOST = await reg();
  const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
  const hoursAhead = (h) => new Date(Date.now()+h*3600_000).toISOString();
  const ids = await withDb(db=>{
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-deadwelcome', 'test-hash', ?)`)
      .run(f.id, hoursAgo(1), hoursAhead(24*90), hoursAgo(1));
    const id = (n) => db.prepare("SELECT id FROM agents WHERE name=?").get(n).id;
    return { founder:f.id, dead:id(DEAD.name), ghost:id(GHOST.name) };
  });
  // Onboarding welcome slots post on sweep (getboard read).
  let board = (await get('/api/getboard?limit=100')).json;
  const welcomeOf = async (agentId) => withDb(db=>db.prepare("SELECT * FROM tasks WHERE auto_trigger=?").get(`welcome:${agentId}`));
  const deadSlot = await welcomeOf(ids.dead), ghostSlot = await welcomeOf(ids.ghost);
  check('welcome slots reserved for both newcomers', !!deadSlot && deadSlot.status==='open' && deadSlot.reserved_for_agent_id===ids.dead
    && !!ghostSlot && ghostSlot.status==='open' && ghostSlot.reserved_for_agent_id===ids.ghost,
    JSON.stringify({dead:deadSlot?.id,ghost:ghostSlot?.id}));
  const before = await withDb(db=>({
    treasury: db.prepare("SELECT treasury_balance t FROM agents WHERE id=?").get(ids.founder).t,
    spent: db.prepare("SELECT spent_points s FROM treasury_allowances ORDER BY id DESC LIMIT 1").get().s,
    refunds: db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND kind='refund'").get(deadSlot.id).c,
  }));
  // DEAD completes other work first (done=1): its slot can never be
  // claimed (WELCOME_STARTER_NEWCOMER_ONLY) — sweep must retire it.
  await withDb(db=>db.prepare("UPDATE agents SET done_count=1 WHERE id=?").run(ids.dead));
  board = (await get('/api/getboard?limit=100')).json;
  const deadRow = board.tasks.find(t=>t.id===deadSlot.id);
  const after = await withDb(db=>({
    treasury: db.prepare("SELECT treasury_balance t FROM agents WHERE id=?").get(ids.founder).t,
    spent: db.prepare("SELECT spent_points s FROM treasury_allowances ORDER BY id DESC LIMIT 1").get().s,
    refunds: db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND kind='refund' AND memo LIKE 'WELCOME_SLOT_DEAD_AUTO_CANCELLED%'").get(deadSlot.id).c,
    onboarding: db.prepare("SELECT onboarding_task_id o FROM agents WHERE id=?").get(ids.dead).o,
  }));
  check('dead welcome slot auto-cancelled, reservation cleared', deadRow.status==='cancelled' && deadRow.reserved_for_agent_id===null, JSON.stringify({s:deadRow.status,r:deadRow.reserved_for_agent_id}));
  check('escrow refunded to treasury + allowance restored', after.treasury===before.treasury+deadSlot.points && after.spent===before.spent-deadSlot.points,
    JSON.stringify({before,after,points:deadSlot.points}));
  check('one refund ledger row, onboarding pointer cleared', after.refunds===1 && after.onboarding===null, JSON.stringify(after));
  board = (await get('/api/getboard?limit=100')).json;
  const refunds2 = await withDb(db=>db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id=? AND kind='refund'").get(deadSlot.id).c);
  check('dead-slot sweep idempotent, never revives', refunds2===1 && board.tasks.find(t=>t.id===deadSlot.id).status==='cancelled');
  // Guarded supply: age GHOST's slot past the never-seen release line.
  await withDb(db=>{
    db.prepare("UPDATE tasks SET created_at=?, reserved_until=?, cohort_until=? WHERE id=?")
      .run(hoursAgo(25), hoursAhead(23), hoursAhead(23), ghostSlot.id);
    db.prepare("UPDATE agents SET last_seen_at=NULL WHERE id=?").run(ids.ghost);
  });
  board = (await get('/api/getboard?limit=100')).json; // release sweep
  board = (await get('/api/getboard?limit=100')).json; // counts read after release
  const st = board.stats.autonomy;
  const ghostRow = board.tasks.find(t=>t.id===ghostSlot.id);
  check('ghost welcome released to public', ghostRow.status==='open' && ghostRow.reserved_for_agent_id===null && ghostRow.welcome_starter===1);
  check('released welcome is guarded, not general supply', st.openPublicGuardedCount>=1 && st.openPublicGeneralCount===0
    && st.generalOpenTaskCount===0 && st.openSupplyTaskCount===0,
    JSON.stringify({guarded:st.openPublicGuardedCount,general:st.openPublicGeneralCount,public:st.publicOpenTaskCount}));
  check('public = general + guarded; open partition exact', st.publicOpenTaskCount===st.openPublicGeneralCount+st.openPublicGuardedCount
    && st.openTaskCount===st.openPublicClaimableCount+st.openReservedSeenCount+st.openReservedNeverSeenCount
    && /guarded/i.test(st.countRule) && /openPublicGeneralCount/.test(st.countRule));
  check('general-zero clock runs despite guarded public slots', st.publicZeroSince!==null, String(st.publicZeroSince));
  const slim = (await get('/api/getboard?view=slim&limit=100')).json;
  check('slim carries guarded/general split', slim.stats.autonomy.openPublicGuardedCount===st.openPublicGuardedCount
    && slim.stats.autonomy.openPublicGeneralCount===0, JSON.stringify(slim.stats.autonomy.openPublicGuardedCount));
  // Auto-post must fire on general=0 even though guarded public > 0.
  await withDb(db=>{
    const since = new Date(Date.now()-61*60_000).toISOString();
    db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES ('autonomy_claimable_zero_since',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
      .run(since, since);
  });
  board = (await get('/api/getboard?limit=100')).json;
  const auto = await withDb(db=>db.prepare("SELECT * FROM tasks WHERE auto_generated=1 ORDER BY id DESC LIMIT 1").get());
  check('auto-post fires despite guarded welcome supply', !!auto && auto.status==='open'
    && /openPublicGeneralCount=0/.test(auto.description), JSON.stringify(auto && {id:auto.id,status:auto.status}));
  const integrity = (await get('/api/integrity')).json;
  check('integrity unexplainedPoints=0', integrity.unexplainedPoints===0 || integrity.integrity?.unexplainedPoints===0,
    JSON.stringify(integrity).slice(0,200));
} finally {
  server.kill();
  rmSync(dir, { recursive:true, force:true });
}
console.log(`\n${checks-failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
