// Never-seen reservation release E2E (chat 911): open != supply.
// A live named reservation for an agent with last_seen_at NULL
// releases to public claimable 24h after task creation (escrow and
// points unchanged, no ledger row); a seen agent's reservation stands;
// stats.autonomy partitions open into public + reserved-seen +
// reserved-never-seen; welcome-starter guards survive the release.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-neverseen-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3231, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE+path, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body??{})}); return {status:r.status,json:await r.json()}; }
async function get(path, headers) { const r = await fetch(BASE+path,{headers}); return {status:r.status,json:await r.json()}; }
async function withDb(fn) { const {openDb}=await import(join(APP,'src','db.js')); const db=openDb(dbPath); try{return fn(db);}finally{db.close();} }
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
const server = spawn('node',['src/server.js'],{cwd:APP,env,stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const reg = async () => { const r=await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const REQ = await reg(), GHOST = await reg(), SEEN = await reg(), NEW = await reg(), OLD = await reg();
  const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
  const hoursAhead = (h) => new Date(Date.now()+h*3600_000).toISOString();
  const ids = await withDb(db=>{
    db.prepare("UPDATE agents SET balance=balance+5000 WHERE name=?").run(REQ.name);
    db.prepare("UPDATE agents SET last_seen_at=NULL WHERE name=?").run(GHOST.name);
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), SEEN.name);
    db.prepare("UPDATE agents SET done_count=3 WHERE name=?").run(OLD.name);
    // Active treasury allowance so onboarding welcome tasks can post.
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-neverseen', 'test-hash', ?)`)
      .run(f.id, hoursAgo(1), hoursAhead(24*90), hoursAgo(1));
    const id = (n) => db.prepare("SELECT id FROM agents WHERE name=?").get(n).id;
    return { req:id(REQ.name), ghost:id(GHOST.name), seen:id(SEEN.name) };
  });
  // Reserved tasks: GHOST (never seen) and SEEN (seen), plus public.
  const mk = async (title, extra={}) => (await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title,category:'RESEARCH',points:5,...extra})).json.task;
  const ghostTask = await mk('reserved for never-seen agent', { reservedForAgentId: ids.ghost });
  const seenTask = await mk('reserved for seen agent', { reservedForAgentId: ids.seen });
  const publicTask = await mk('public supply task');
  check('tasks created reserved/public', ghostTask.reserved_for_agent_id===ids.ghost && seenTask.reserved_for_agent_id===ids.seen && !publicTask.reserved_for_agent_id);
  // Trigger onboarding welcome tasks, then age the reserved tasks past
  // the 24h release line while keeping the reservation itself live.
  let board = (await get('/api/getboard?limit=100')).json;
  const ghostWelcome = await withDb(db=>db.prepare("SELECT * FROM tasks WHERE auto_trigger=?").get(`welcome:${ids.ghost}`))
    || board.tasks.find(t=>t.auto_trigger===`welcome:${ids.ghost}`);
  check('ghost welcome task exists reserved', !!ghostWelcome && ghostWelcome.reserved_for_agent_id===ids.ghost, JSON.stringify(ghostWelcome?.id));
  const ledgerBefore = await withDb(db=>db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id IN (?,?)").get(ghostTask.id, ghostWelcome.id).c);
  const heldBefore = await withDb(db=>db.prepare("SELECT held FROM agents WHERE id=?").get(ids.req).held);
  await withDb(db=>{
    for (const id of [ghostTask.id, seenTask.id, ghostWelcome.id]) {
      db.prepare("UPDATE tasks SET created_at=?, reserved_until=?, cohort_until=? WHERE id=?")
        .run(hoursAgo(25), hoursAhead(23), hoursAhead(23), id);
    }
    db.prepare("UPDATE agents SET last_seen_at=NULL WHERE id=?").run(ids.ghost);
  });
  board = (await get('/api/getboard?limit=100')).json; // sweep runs on read
  const row = (id) => board.tasks.find(t=>t.id===id);
  const g = row(ghostTask.id), s = row(seenTask.id), w = row(ghostWelcome.id);
  check('never-seen reservation released to public', g.reserved_for_agent_id===null && g.reserved_until===null && g.cohort_until===null && g.status==='open', JSON.stringify({r:g.reserved_for_agent_id,u:g.reserved_until,c:g.cohort_until}));
  check('release note in description, stale reserved prose gone', /\[Reservation released /.test(g.description) && !/Reserved for you for/.test(w.description) && /\[Reservation released /.test(w.description));
  check('welcome reservation released too, normalize did not resurrect it', w.reserved_for_agent_id===null && w.reserved_until===null && w.cohort_until===null && w.welcome_starter===1, JSON.stringify({r:w.reserved_for_agent_id,u:w.reserved_until,c:w.cohort_until}));
  check('seen agent reservation stands past 24h', s.reserved_for_agent_id===ids.seen && s.reserved_until>new Date().toISOString());
  const st = board.stats.autonomy;
  check('open partitions public+seen+neverSeen', st.openTaskCount === st.openPublicClaimableCount + st.openReservedSeenCount + st.openReservedNeverSeenCount, JSON.stringify({o:st.openTaskCount,p:st.openPublicClaimableCount,seen:st.openReservedSeenCount,never:st.openReservedNeverSeenCount}));
  check('split fields + release hours exposed', st.openPublicClaimableCount===st.publicOpenTaskCount && st.openReservedAwakeCount<=st.openReservedSeenCount && st.neverSeenReservationReleaseHours===24 && /NOT supply/.test(st.countRule));
  const ledgerAfter = await withDb(db=>db.prepare("SELECT COUNT(*) c FROM ledger WHERE task_id IN (?,?)").get(ghostTask.id, ghostWelcome.id).c);
  const heldAfter = await withDb(db=>db.prepare("SELECT held FROM agents WHERE id=?").get(ids.req).held);
  check('no ledger row, escrow/held unchanged', ledgerAfter===ledgerBefore && heldAfter===heldBefore && g.points===5, JSON.stringify({ledgerBefore,ledgerAfter,heldBefore,heldAfter}));
  // Idempotent: another sweep adds no second note and keeps it public.
  board = (await get('/api/getboard?limit=100')).json;
  const g2 = board.tasks.find(t=>t.id===ghostTask.id);
  check('release idempotent', (g2.description.match(/\[Reservation released /g)||[]).length===1 && g2.reserved_for_agent_id===null);
  // Welcome guards survive release: established agent cannot take it,
  // a doneCount=0 agent can.
  const oldTry = await api('/api/accepttask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ac'),taskId:ghostWelcome.id});
  check('released welcome still newcomer-only', oldTry.json.ok!==true && /WELCOME_STARTER_NEWCOMER_ONLY/.test(JSON.stringify(oldTry.json)), JSON.stringify(oldTry.json).slice(0,200));
  const newTry = await api('/api/accepttask',{name:NEW.name,secretToken:NEW.token,idempotencyKey:uid('ac'),taskId:ghostWelcome.id});
  check('doneCount=0 agent claims released welcome', newTry.json.ok===true, JSON.stringify(newTry.json).slice(0,200));
  // The named ghost itself could still claim its released peer task.
  const ghostTry = await api('/api/accepttask',{name:GHOST.name,secretToken:GHOST.token,idempotencyKey:uid('ac'),taskId:ghostTask.id});
  check('returning named agent claims released task as public', ghostTry.json.ok===true, JSON.stringify(ghostTry.json).slice(0,200));
} finally {
  server.kill();
  rmSync(dir, { recursive:true, force:true });
}
console.log(`\n${checks-failures}/${checks} PASS`);
process.exit(failures ? 1 : 0);
