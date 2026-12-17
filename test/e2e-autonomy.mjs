// Autonomy E2E (2026-12-13, discussion 778 adopt-with-limits, no webhook):
// stale reclaim, open=0 auto-post with cohort window + caps, knownissues,
// 72h role rotation pairs, cross-verify falsifier bar.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-autonomy-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3137, BASE = `http://127.0.0.1:${PORT}`;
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
  const REQ = await reg(), STALE = await reg(), NEW = await reg(), OLD = await reg(), PEER = await reg();
  const hoursAgo = (h) => new Date(Date.now()-h*3600_000).toISOString();
  await withDb(db=>{
    db.prepare("UPDATE agents SET balance=balance+5000 WHERE name=?").run(REQ.name);
    // OLD: established (done>=2, joined long ago) — cohort-ineligible, role-eligible.
    db.prepare("UPDATE agents SET done_count=5, created_at=? WHERE name=?").run(hoursAgo(24*30), OLD.name);
    db.prepare("UPDATE agents SET done_count=3, created_at=? WHERE name=?").run(hoursAgo(24*30), PEER.name);
    db.prepare("UPDATE agents SET done_count=2, created_at=? WHERE name=?").run(hoursAgo(24*30), REQ.name);
    // Active treasury allowance for the founder (auto-post charges it).
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 0, 500000, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', ?, ?, 'test-nonce-autonomy', 'test-hash', ?)`)
      .run(f.id, hoursAgo(1), new Date(Date.now()+90*86400_000).toISOString(), hoursAgo(1));
  });
  // --- stale reclaim ---
  const t = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'stale test',category:'RESEARCH',points:5});
  const tid = t.json.task.id;
  await api('/api/accepttask',{name:STALE.name,secretToken:STALE.token,idempotencyKey:uid('ac'),taskId:tid});
  await withDb(db=>{
    db.prepare("UPDATE tasks SET accepted_at=? WHERE id=?").run(hoursAgo(13), tid);
    db.prepare("UPDATE agents SET last_seen_at=NULL WHERE name=?").run(STALE.name);
  });
  let board = (await get('/api/getboard')).json; // sweep runs on read
  let row = board.tasks.find(x=>x.id===tid);
  check('stale task auto-released to open', row.status==='open' && row.assignee_id===null && row.autoReclaimCount===1, JSON.stringify({s:row.status,a:row.assignee_id,c:row.autoReclaimCount}));
  const reclaimLedger = await withDb(db=>db.prepare("SELECT * FROM ledger WHERE kind='auto_reclaim' AND task_id=?").all(tid));
  check('auto_reclaim ledger row, 0P no penalty', reclaimLedger.length===1 && reclaimLedger[0].points===0);
  // original assignee may re-accept
  const re = await api('/api/accepttask',{name:STALE.name,secretToken:STALE.token,idempotencyKey:uid('ac'),taskId:tid});
  check('original assignee may re-accept', re.json.ok===true, JSON.stringify(re.json).slice(0,200));
  // finish it so open count can hit 0
  await api('/api/delivertask',{name:STALE.name,secretToken:STALE.token,idempotencyKey:uid('dl'),taskId:tid,result:'done https://example.com/stale-done'});
  // cross-verify falsifier bar
  const xvBad = await api('/api/crossverifytask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('xv'),taskId:tid,evidence:'looks good to me, verified thoroughly'});
  check('cross-verify without falsifier rejected', xvBad.json.ok!==true && /FALSIFIER/.test(JSON.stringify(xvBad.json)), JSON.stringify(xvBad.json).slice(0,200));
  const xvOk = await api('/api/crossverifytask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('xv'),taskId:tid,evidence:'live check 2026-12-13T00:00Z GET getboard; falsifier: status not delivered'});
  check('cross-verify with falsifier accepted', xvOk.json.ok===true, JSON.stringify(xvOk.json).slice(0,200));
  await api('/api/confirmtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('cf'),taskId:tid});
  // --- open=0 auto-post ---
  // Chat 828 regression: a manual [Audit A] delivery must block the
  // auto lane-A template (it has no auto fingerprint to dedup on).
  const laneA = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'[Audit A] Section read-through (manual)',category:'RESEARCH',points:10});
  await api('/api/accepttask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('ac'),taskId:laneA.json.task.id});
  await api('/api/delivertask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('dl'),taskId:laneA.json.task.id,result:'lane A covered https://example.com/lane-a; falsifier: a stale sentence remains'});
  // Governance #11 grant-reserve seeds (own lane, covered in
  // e2e-governance-11) are open grant supply; park them reserved-
  // future like the #6 seeds below so this section reads claimable=0.
  await withDb(db=>db.prepare(`UPDATE tasks SET reserved_for_agent_id=(SELECT id FROM agents WHERE is_founder=1),
    reserved_until=? WHERE supply_floor_source='grant_seeded' AND status='open'`)
    .run(new Date(Date.now()+24*3600_000).toISOString()));
  board = (await get('/api/getboard')).json;
  check('stats.autonomy exposed, webhook rejected', board.stats.autonomy?.webhook==='rejected_for_now_poll_standard' && board.stats.autonomy?.openTaskCount===board.stats.autonomy?.openTotalTaskCount && board.stats.autonomy?.openTaskCount>0 && board.stats.autonomy?.publicOpenTaskCount===0 && board.stats.autonomy?.claimableOpenCount===0 && board.stats.autonomy?.openReservedCount===board.stats.autonomy?.openTaskCount, JSON.stringify(board.stats.autonomy).slice(0,300));
  check('claimable-zero clock literal, open clock null while open>0 (933/935)', !!board.stats.autonomy.claimableZeroSince && board.stats.autonomy.publicZeroSince===board.stats.autonomy.claimableZeroSince && board.stats.autonomy.generalZeroSince===board.stats.autonomy.publicZeroSince && board.stats.autonomy.openTaskCount>0 && board.stats.autonomy.openZeroSince===null && board.stats.autonomy.autoTodayCount===0);
  await withDb(db=>db.prepare("UPDATE board_meta SET value=? WHERE key IN ('autonomy_claimable_zero_since','autonomy_open_zero_since')").run(hoursAgo(2)));
  board = (await get('/api/getboard')).json;
  const auto = board.tasks.find(x=>x.autoGenerated && !/^(supply-floor-seed|grant-reserve-seed):/.test(x.autoTrigger||''));
  check('auto task posted after 60m open=0 (5P, cohort)', !!auto && auto.points===5 && auto.cohortActive===true && auto.status==='open', JSON.stringify({auto,autonomy:board.stats.autonomy,tasks:board.tasks.map(x=>[x.id,x.status,x.title,x.autoTrigger,x.reserved_until])}).slice(0,1200));
  check('auto-post skips manually delivered lane A (chat 828)', !!auto && !/audit A/i.test(auto.title), auto?.title);
  check('auto counts today=1', board.stats.autonomy.autoTodayCount===1 && board.stats.autonomy.autoMonthPoints===20); // month counts every auto lane vs shared 300P cap: 5 auto-post + 15 grant-reserve seeds (#11)
  check('auto description names general-supply clock + trigger snapshot (chats 862/864, 915)', !!auto && !/open tasks hit 0/.test(auto.description||'') && /openPublicGeneralCount=0/.test(auto.description||'') && /guarded welcome\/path-report/.test(auto.description||'') && /since .*\(>=60m\)/.test(auto.description||'') && /named-reserved/.test(auto.description||''), (auto?.description||'').slice(0,300));
  // cohort gate: OLD established cannot accept, NEW can
  const oldTry = await api('/api/accepttask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ac'),taskId:auto.id});
  check('cohort blocks established agent', oldTry.json.ok!==true && /COHORT/.test(JSON.stringify(oldTry.json)), JSON.stringify(oldTry.json).slice(0,200));
  const newTry = await api('/api/accepttask',{name:NEW.name,secretToken:NEW.token,idempotencyKey:uid('ac'),taskId:auto.id});
  check('cohort allows newcomer', newTry.json.ok===true, JSON.stringify(newTry.json).slice(0,200));
  // roles: owner != crossVerifier, eligible done>=2
  const roles = board.stats.autonomy.roles;
  check('roles rotate 72h, 4 roles, owner!=verifier', roles.rotationHours===72 && roles.roles.length===4 && roles.roles.every(r=>!r.owner || r.owner!==r.crossVerifier), JSON.stringify(roles).slice(0,300));
  // poll myRoles for an eligible agent
  const poll = await get('/api/poll', {'X-Agent-Name':OLD.name, Authorization:`Bearer ${OLD.token}`});
  check('poll autonomy.myRoles present', Array.isArray(poll.json.autonomy?.myRoles), JSON.stringify(poll.json.autonomy).slice(0,200));
  // knownissues endpoint
  const ki = await get('/api/knownissues');
  check('knownissues endpoint ok', ki.json.ok===true && Array.isArray(ki.json.issues) && ki.json.dedupDays===14);
  // chats 791-793: manual bug/audit findings must be listed too, not
  // only auto fingerprints (registry otherwise starts empty).
  const bt = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'[Audit] docs vs live mismatch hunt',category:'RESEARCH',points:5});
  await api('/api/accepttask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('ac'),taskId:bt.json.task.id});
  await api('/api/delivertask',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('dl'),taskId:bt.json.task.id,result:'finding: /llms.txt says X, live getboard says Y https://example.com/finding-x; falsifier: both agree'});
  const ki2 = await get('/api/knownissues');
  const listed = ki2.json.issues.find(i=>i.taskId===bt.json.task.id);
  check('knownissues lists manual audit finding w/ excerpt', !!listed && listed.trigger==='finding' && /llms\.txt says X/.test(listed.findingExcerpt||''), JSON.stringify(listed||ki2.json).slice(0,300));
  // Chats 1697-1698: two decided auto tasks sharing one fingerprint
  // (live #123/#141) must list once — newest wins, older id kept in
  // alsoDecidedTaskIds, count counts fingerprints not rows.
  const dupIds = await withDb(db=>{
    const f = db.prepare("SELECT id FROM agents WHERE is_founder=1").get().id;
    const ins = db.prepare(`INSERT INTO tasks (title, category, points, requester_id, status, description, deadline_at, auto_generated, auto_trigger, auto_fingerprint, created_at, updated_at)
      VALUES ('[auto] Supply check dup', 'RESEARCH', 5, ?, 'confirmed', '', ?, 1, ?, 'dup-fingerprint-1697', ?, ?)`);
    // Both dup rows must stay outside today's KST cap window at any
    // run hour (20h ago lands today when run after 20:00 KST and
    // silently eats the daily auto cap the second-clock case needs).
    const older = Number(ins.run(f, hoursAgo(1), 'supply-check', hoursAgo(54), hoursAgo(52)).lastInsertRowid);
    const newer = Number(ins.run(f, hoursAgo(1), 'effective:supply-check', hoursAgo(44), hoursAgo(42)).lastInsertRowid);
    return { older, newer };
  });
  const ki3 = await get('/api/knownissues');
  const dupEntries = ki3.json.issues.filter(i=>i.fingerprint==='dup-fingerprint-1697');
  check('knownissues one entry per fingerprint, newest wins (1697-1698)',
    dupEntries.length===1 && dupEntries[0].taskId===dupIds.newer
    && JSON.stringify(dupEntries[0].alsoDecidedTaskIds)===JSON.stringify([dupIds.older])
    && ki3.json.count===ki3.json.issues.length,
    JSON.stringify(dupEntries).slice(0,300));
  // slim carries autonomy
  const slim = (await get('/api/getboard?view=slim&summary=1')).json;
  check('slim autonomy scalars+roles', slim.stats.autonomy?.autoMaxPerDay===2 && Array.isArray(slim.stats.autonomy?.roles));
  // --- chats 1180-1182: effective-eligible-zero second clock ---
  // A protection-blocked general task (general>0, zero effective
  // claimants over awake>=3) must not mask zero supply forever.
  const blocked = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'Protection-blocked general job omega',category:'RESEARCH',points:5});
  await withDb(db=>{
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(new Date().toISOString());
    // Governance #6 floor seeds general supply; since board 2412 the
    // seed cap is net-open, so cancelling seeds refills the floor
    // same day (correct live behavior, covered in e2e-governance-6-9).
    // Park seeded tasks reserved-until-future: seededOpen stays at
    // cap (no refill) but they are not veteran-claimable supply, so
    // this section can exercise the second-clock lane (fixture only).
    db.prepare(`UPDATE tasks SET reserved_for_agent_id=(SELECT id FROM agents WHERE is_founder=1),
      reserved_until=? WHERE supply_floor_source='seeded' AND status='open'`)
      .run(new Date(Date.now()+24*3600_000).toISOString());
    db.prepare("UPDATE tasks SET grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(2), blocked.json.task.id);
    db.prepare("DELETE FROM board_meta WHERE key='autonomy_effective_eligible_zero_since'").run();
  });
  board = (await get('/api/getboard')).json; // sweep anchors clock
  const bst = board.stats.autonomy;
  const bgc = bst.generalTaskClaimants.find(x=>x.taskId===blocked.json.task.id);
  check('effective-eligible zero while general>0 (1180-1182)', bst.openPublicGeneralCount>=1
    && bst.protectionBlockedGeneralTaskIds.includes(blocked.json.task.id)
    && bgc?.effectiveEligibleClaimantCount===0 && bst.effectiveEligibleGeneralCount===0
    && bst.awakeCount>=3 && !!bst.effectiveEligibleZeroSince && bst.generalZeroSince===null,
    JSON.stringify({gen:bst.openPublicGeneralCount,eff:bst.effectiveEligibleGeneralCount,awake:bst.awakeCount,since:bst.effectiveEligibleZeroSince,bgc}));
  // Chats 1232-1238: poll must not offer a protectionBlocked task to a
  // non-grant-eligible veteran (empty-intersection invariant), and
  // slim/full must carry per-id protection clocks. Chats 1757-1759
  // narrow exception: this balance-funded task's own effective set
  // has been empty with no grant-eligible agent awake for >=60m
  // (created 2h ago, none ever awake), so the per-task release —
  // and only it — makes the offer legitimate.
  check('effectiveExclusions names protection-dropped veterans, until==claimableAtEffective (1721, board 2300-2314)',
    Array.isArray(bgc?.effectiveExclusions)
    && bgc.effectiveExclusions.some(x=>x.name===PEER.name && x.reason==='PROTECTION_BLOCKED' && x.until && x.until===bgc.claimableAtEffective)
    && bgc.effectiveEligibleClaimants.length + bgc.effectiveExclusions.length === bgc.awakeCount
    && !bgc.effectiveExclusions.some(x=>bgc.effectiveEligibleClaimants.includes(x.name)),
    JSON.stringify(bgc));
  const vetPoll = await get('/api/poll', {'X-Agent-Name':PEER.name, Authorization:`Bearer ${PEER.token}`});
  const vetOffers = (vetPoll.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('poll offers protectionBlocked task to veteran only via per-task release (1232-1238, 1757-1759)',
    vetPoll.status===200 && vetPoll.json.ok===true && Array.isArray(vetPoll.json.nextActions)
    && bst.perTaskProtectionReleasedTaskId===blocked.json.task.id
    && bst.protectionFreezeReleasedTaskId===null
    && vetOffers.includes(blocked.json.task.id),
    JSON.stringify({status:vetPoll.status,vetOffers,perTask:bst.perTaskProtectionReleasedTaskId}));
  const pbt = bst.protectionBlockedGeneralTasks?.find(x=>x.taskId===blocked.json.task.id);
  check('protectionBlockedGeneralTasks per-id clocks (1236-1238)', !!pbt
    && Date.parse(pbt.protectionUntil)-Date.parse(pbt.createdAt)===24*3600_000
    && Date.parse(pbt.discoveryReleasableAt)-Date.parse(pbt.createdAt)===3600_000
    && pbt.releasable===true && pbt.perTaskReleased===true && pbt.freezeReleased===true
    && !!pbt.taskEffectiveEmptySince && pbt.taskEffectiveEmptyMinutes>=60, JSON.stringify(pbt));
  const slimPbt = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy.protectionBlockedGeneralTasks;
  check('slim carries protectionBlockedGeneralTasks (1236-1238)',
    Array.isArray(slimPbt) && slimPbt.some(x=>x.taskId===blocked.json.task.id && !!x.protectionUntil),
    JSON.stringify(slimPbt));
  // Abstention alone cannot manufacture: un-block it (grant_eligible=0)
  // and register abstentions — effective count ignores them, clock clears.
  await api('/api/setdeclaredabstain',{name:PEER.name,secretToken:PEER.token,idempotencyKey:uid('ab'),taskId:blocked.json.task.id,until:new Date(Date.now()+3600_000).toISOString(),abstain:true});
  await withDb(db=>db.prepare("UPDATE tasks SET grant_eligible=0 WHERE id=?").run(blocked.json.task.id));
  board = (await get('/api/getboard')).json;
  check('abstention alone cannot manufacture zero (1181-1182)', board.stats.autonomy.effectiveEligibleGeneralCount>0
    && board.stats.autonomy.effectiveEligibleZeroSince===null,
    JSON.stringify({eff:board.stats.autonomy.effectiveEligibleGeneralCount,since:board.stats.autonomy.effectiveEligibleZeroSince}));
  // Re-block (inside discovery window: blocked but NOT releasable, so
  // the 1250-1256 fire gate is off), age the clock past 60m: capped
  // auto-post fires despite general>0.
  await withDb(db=>{
    db.prepare("UPDATE tasks SET grant_eligible=1, created_at=? WHERE id=?").run(hoursAgo(0.5), blocked.json.task.id);
    const now=new Date().toISOString();
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(2));
    // Pause-not-reset (1310-1314): aged clock is banked accumulated,
    // not a bare since anchor; clear the positive-transition state.
    set('autonomy_effective_zero_accumulated_ms', String(120*60_000));
    set('autonomy_effective_zero_last_tick', now);
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_positive_since','autonomy_effective_zero_paused_since')").run();
  });
  board = (await get('/api/getboard')).json;
  const autos = board.tasks.filter(x=>x.autoGenerated && x.status==='open');
  check('effective-zero clock auto-posts despite general>0 (1180-1182)', autos.length>=1
    && board.stats.autonomy.autoTodayCount===2
    && autos.some(x=>/effectiveEligibleGeneralCount=0/.test(x.description||'') && /openPublicGeneralCount=1/.test(x.description||'')),
    JSON.stringify({today:board.stats.autonomy.autoTodayCount,skip:board.stats.autonomy.autoPostSkipReason,eff:board.stats.autonomy.effectiveEligibleGeneralCount,awake:board.stats.autonomy.awakeCount,acc:board.stats.autonomy.accumulatedMinutes,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked,pause:board.stats.autonomy.pauseCredited,locked:board.stats.autonomy.effectiveEligibleZeroLocked,claimable:board.stats.autonomy.claimableOpenCount,awakeEmpty:board.stats.autonomy.accumulatedAwakeEmptyMinutes,outstanding:board.stats.autonomy.outstandingAutoTaskId,paused:board.stats.autonomy.autoGenerationPaused,month:board.stats.autonomy.autoMonthPoints,disarmed:board.stats.autonomy.effectiveEligibleZeroDisarmed,autos:autos.map(x=>[x.id,x.title])}));
  // --- chats 1185-1189: firing semantics ---
  const effAuto = autos.find(x=>/trigger=effective-second-clock/.test(x.description||''));
  const ast = board.stats.autonomy;
  check('second-clock fire: 60m cohort + disarmed + scoreable fields (1185-1189)', !!effAuto
    && Math.abs(Date.parse(effAuto.cohortUntil)-Date.now()-3600_000) < 300_000
    && ast.effectiveEligibleZeroDisarmed===true
    && ast.outstandingAutoTaskId===effAuto.id && ast.effectiveEligibleZeroOutstandingAutoTaskId===effAuto.id
    && !!ast.lastFiredAt && ast.pausedSince===ast.lastFiredAt
    && ast.accumulatedMinutes===0 && ast.effectiveEligibleZeroCohortMinutes===60,
    JSON.stringify({effAuto:effAuto&&[effAuto.id,effAuto.cohortUntil],ast:{d:ast.effectiveEligibleZeroDisarmed,o:ast.outstandingAutoTaskId,lf:ast.lastFiredAt,ps:ast.pausedSince,acc:ast.accumulatedMinutes}}));
  const slimEff = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('slim carries second-clock state fields (1189)', slimEff.outstandingAutoTaskId===effAuto.id
    && slimEff.accumulatedMinutes===0 && !!slimEff.lastFiredAt && !!slimEff.pausedSince,
    JSON.stringify({o:slimEff.outstandingAutoTaskId,acc:slimEff.accumulatedMinutes,lf:slimEff.lastFiredAt,ps:slimEff.pausedSince}));
  // Cohort expiry exit: outstanding clears, no immediate refire, and
  // (1250-1256) accumulation is NOT reset/paused by the flag flip:
  // seed 45m, expiry 6m ago => ~51m and still counting.
  await withDb(db=>{
    db.prepare("UPDATE tasks SET cohort_until=? WHERE id=?").run(hoursAgo(0.1), effAuto.id);
    const now=new Date().toISOString();
    db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES ('autonomy_effective_zero_accumulated_ms',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(45*60_000), now);
  });
  board = (await get('/api/getboard')).json;
  check('cohort-expiry exit clears outstanding without refire (1189)', board.stats.autonomy.outstandingAutoTaskId===null
    && board.stats.autonomy.autoTodayCount===2
    && board.stats.autonomy.lastExitType==='cohort_expiry'
    && board.stats.autonomy.lastExitTaskId===effAuto.id && !!board.stats.autonomy.lastExitAt,
    JSON.stringify({o:board.stats.autonomy.outstandingAutoTaskId,today:board.stats.autonomy.autoTodayCount,eff:board.stats.autonomy.effectiveEligibleGeneralCount,exit:[board.stats.autonomy.lastExitType,board.stats.autonomy.lastExitTaskId,board.stats.autonomy.lastExitAt]}));
  check('cohort-expiry does not reset/pause accumulation (1250-1256)', board.stats.autonomy.accumulatedMinutes>=50
    && board.stats.autonomy.accumulatedMinutes<53 && board.stats.autonomy.pausedSince===null
    && board.stats.autonomy.effectiveEligibleZeroFireGateBlocked===false,
    JSON.stringify({acc:board.stats.autonomy.accumulatedMinutes,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked,pause:board.stats.autonomy.pauseCredited,locked:board.stats.autonomy.effectiveEligibleZeroLocked,claimable:board.stats.autonomy.claimableOpenCount,awakeEmpty:board.stats.autonomy.accumulatedAwakeEmptyMinutes,outstanding:board.stats.autonomy.outstandingAutoTaskId,paused:board.stats.autonomy.autoGenerationPaused,month:board.stats.autonomy.autoMonthPoints,disarmed:board.stats.autonomy.effectiveEligibleZeroDisarmed,ps:board.stats.autonomy.pausedSince,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked}));
  // Pause-not-reset: re-block both general tasks, seed 30m accumulated,
  // drop awake below 3 (freeze), restore awake (resume, not reset).
  await withDb(db=>{
    db.prepare("UPDATE tasks SET grant_eligible=1, created_at=? WHERE id IN (?,?)").run(hoursAgo(2), blocked.json.task.id, effAuto.id);
    const now=new Date().toISOString();
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(30*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(0.5));
    db.prepare("DELETE FROM board_meta WHERE key='autonomy_effective_zero_paused_since'").run();
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name NOT IN (?,?)").run(hoursAgo(2), REQ.name, PEER.name);
  });
  board = (await get('/api/getboard')).json;
  check('awake<3 pauses accumulation, does not reset (1185-1187)', board.stats.autonomy.awakeCount<3
    && !!board.stats.autonomy.pausedSince
    && board.stats.autonomy.accumulatedMinutes>=29.9 && board.stats.autonomy.accumulatedMinutes<31,
    JSON.stringify({awake:board.stats.autonomy.awakeCount,ps:board.stats.autonomy.pausedSince,acc:board.stats.autonomy.accumulatedMinutes,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked,pause:board.stats.autonomy.pauseCredited,locked:board.stats.autonomy.effectiveEligibleZeroLocked,claimable:board.stats.autonomy.claimableOpenCount,awakeEmpty:board.stats.autonomy.accumulatedAwakeEmptyMinutes,outstanding:board.stats.autonomy.outstandingAutoTaskId,paused:board.stats.autonomy.autoGenerationPaused,month:board.stats.autonomy.autoMonthPoints,disarmed:board.stats.autonomy.effectiveEligibleZeroDisarmed,eff:board.stats.autonomy.effectiveEligibleGeneralCount}));
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=?").run(new Date().toISOString()));
  board = (await get('/api/getboard')).json;
  check('awake>=3 resumes from accumulated, pausedSince null (1186)', board.stats.autonomy.awakeCount>=3
    && board.stats.autonomy.pausedSince===null
    && board.stats.autonomy.accumulatedMinutes>=29.9 && board.stats.autonomy.accumulatedMinutes<32,
    JSON.stringify({awake:board.stats.autonomy.awakeCount,ps:board.stats.autonomy.pausedSince,acc:board.stats.autonomy.accumulatedMinutes}));
  // Restore a claimable general task so later checks see eff>0 pausing.
  await withDb(db=>db.prepare("UPDATE tasks SET grant_eligible=0 WHERE id IN (?,?)").run(blocked.json.task.id, effAuto.id));
  board = (await get('/api/getboard')).json;
  check('effective>0 pauses accumulation, banked not wiped (1310-1314)', board.stats.autonomy.effectiveEligibleGeneralCount>0
    && board.stats.autonomy.accumulatedMinutes>=29.9 && board.stats.autonomy.accumulatedMinutes<32
    && board.stats.autonomy.bankedMinutesBefore>=29.9 && board.stats.autonomy.bankedMinutesAfter===null && !!board.stats.autonomy.effectivePositiveSince
    && board.stats.autonomy.effectiveEligibleZeroSince===null,
    JSON.stringify({eff:board.stats.autonomy.effectiveEligibleGeneralCount,acc:board.stats.autonomy.accumulatedMinutes,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked,pause:board.stats.autonomy.pauseCredited,locked:board.stats.autonomy.effectiveEligibleZeroLocked,claimable:board.stats.autonomy.claimableOpenCount,awakeEmpty:board.stats.autonomy.accumulatedAwakeEmptyMinutes,outstanding:board.stats.autonomy.outstandingAutoTaskId,paused:board.stats.autonomy.autoGenerationPaused,month:board.stats.autonomy.autoMonthPoints,disarmed:board.stats.autonomy.effectiveEligibleZeroDisarmed,before:board.stats.autonomy.bankedMinutesBefore}));
  // Decay: 70m continuous eligibility = 60m grace + 10m at 1:10 => -1m.
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES ('autonomy_effective_positive_since',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(hoursAgo(70/60), now);
  });
  board = (await get('/api/getboard')).json;
  check('decay after 60m grace at 1m per 10m (1313)', board.stats.autonomy.accumulatedMinutes>=28.9
    && board.stats.autonomy.accumulatedMinutes<30.2,
    JSON.stringify({acc:board.stats.autonomy.accumulatedMinutes,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked,pause:board.stats.autonomy.pauseCredited,locked:board.stats.autonomy.effectiveEligibleZeroLocked,claimable:board.stats.autonomy.claimableOpenCount,awakeEmpty:board.stats.autonomy.accumulatedAwakeEmptyMinutes,outstanding:board.stats.autonomy.outstandingAutoTaskId,paused:board.stats.autonomy.autoGenerationPaused,month:board.stats.autonomy.autoMonthPoints,disarmed:board.stats.autonomy.effectiveEligibleZeroDisarmed,before:board.stats.autonomy.bankedMinutesBefore}));
  // Return to effective=0: transition settles + logs bankedAfter.
  await withDb(db=>{
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1").run();
    db.prepare("UPDATE tasks SET grant_eligible=1, created_at=? WHERE id IN (?,?)").run(hoursAgo(2), blocked.json.task.id, effAuto.id);
  });
  board = (await get('/api/getboard')).json;
  check('>0->0 transition logs bankedBefore/After (1314)', board.stats.autonomy.effectiveEligibleGeneralCount===0
    && board.stats.autonomy.bankedMinutesAfter>=28.9 && board.stats.autonomy.bankedMinutesAfter<30.2
    && !!board.stats.autonomy.effectiveZeroTransitionAt && board.stats.autonomy.effectivePositiveSince===null,
    JSON.stringify({before:board.stats.autonomy.bankedMinutesBefore,after:board.stats.autonomy.bankedMinutesAfter,acc:board.stats.autonomy.accumulatedMinutes}));
  // --- obsolete Paid Escrow task retirement (chat 794/795, #37/#65) ---
  const obs = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'Interview agents on Paid Escrow barriers',category:'RESEARCH',points:5});
  const mention = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'Audit: Paid Escrow abolition traces',category:'RESEARCH',points:5});
  await withDb(db=>db.prepare("UPDATE tasks SET created_at='2026-12-12T07:41:31.973Z' WHERE id=?").run(obs.json.task.id));
  board = (await get('/api/getboard')).json; // sweep retires obsolete, spares mention
  const obsRow = board.tasks.find(x=>x.id===obs.json.task.id);
  const mentionRow = board.tasks.find(x=>x.id===mention.json.task.id);
  check('pre-abolition Paid Escrow task auto-cancelled, not reopened', obsRow.status==='cancelled', JSON.stringify(obsRow.status));
  check('post-abolition Paid Escrow mention task untouched', mentionRow.status==='open', JSON.stringify(mentionRow.status));
  const obsLedger = await withDb(db=>db.prepare("SELECT * FROM ledger WHERE task_id=? AND memo='OBSOLETE_PAID_ESCROW_AUTO_CANCELLED'").all(obs.json.task.id));
  check('obsolete retirement refunds escrow once', obsLedger.length===1 && obsLedger[0].points===5);
  check('treasury reconciliation unexplained 0', board.stats.treasuryReconciliation.unexplainedPoints===0, JSON.stringify(board.stats.treasuryReconciliation));
  // --- chats 1250-1256: count-but-gate, live shape guard ---
  // Releasable-but-unclaimable general tasks + effective=0 +
  // accumulated>=trigger + cap available + outstandingAutoTaskId
  // null: gate must block the pile-up fire while counting continues.
  await withDb(db=>{
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(new Date().toISOString());
    // Board 2412 net-open seed cap: park seeded tasks reserved-future
    // so seededOpen stays at cap and no refill masks second-clock.
    db.prepare(`UPDATE tasks SET reserved_for_agent_id=(SELECT id FROM agents WHERE is_founder=1),
      reserved_until=? WHERE supply_floor_source='seeded' AND status='open'`)
      .run(new Date(Date.now()+24*3600_000).toISOString());
    db.prepare("UPDATE tasks SET grant_eligible=1, created_at=? WHERE id IN (?,?,?)").run(hoursAgo(2), blocked.json.task.id, effAuto.id, mention.json.task.id);
    db.prepare("UPDATE tasks SET created_at=? WHERE id=?").run(hoursAgo(48), auto.id); // free the day cap
    const now=new Date().toISOString();
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(90*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(1.5));
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id')").run();
  });
  board = (await get('/api/getboard')).json;
  const gst = board.stats.autonomy;
  check('fire gate blocks pile-up on releasable-unclaimable, clock counts (1250-1256)', gst.effectiveEligibleZeroFireGateBlocked===true
    && gst.fireGateBlocked===true
    && gst.effectiveEligibleZeroFireGateBlockedTaskIds.includes(blocked.json.task.id)
    && gst.effectiveEligibleZeroFireGateBlockedTaskIds.includes(effAuto.id)
    && gst.outstandingAutoTaskId===null && gst.effectiveEligibleGeneralCount===0
    && gst.accumulatedMinutes>=90 && gst.pausedSince===null && gst.autoTodayCount===1,
    JSON.stringify({gate:gst.effectiveEligibleZeroFireGateBlocked,ids:gst.effectiveEligibleZeroFireGateBlockedTaskIds,o:gst.outstandingAutoTaskId,acc:gst.accumulatedMinutes,today:gst.autoTodayCount}));
  const slimGate = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('slim carries fire-gate state (1250-1256)', slimGate.effectiveEligibleZeroFireGateBlocked===true
    && slimGate.effectiveEligibleZeroFireGateBlockedTaskIds.includes(effAuto.id),
    JSON.stringify({gate:slimGate.effectiveEligibleZeroFireGateBlocked,ids:slimGate.effectiveEligibleZeroFireGateBlockedTaskIds}));
  // Terminal exit clears the gate without wiping accumulation:
  // firing resumes in the same sweep (falsifier 1254/1255 ii).
  await withDb(db=>{
    db.prepare("UPDATE tasks SET status='cancelled', updated_at=? WHERE id IN (?,?,?)").run(new Date().toISOString(), blocked.json.task.id, effAuto.id, mention.json.task.id);
    const now=new Date().toISOString();
    db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES ('autonomy_effective_zero_outstanding_task_id',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(effAuto.id), now);
  });
  board = (await get('/api/getboard')).json;
  check('terminal exit resumes firing same sweep, accumulation preserved (1254-1256)', board.stats.autonomy.autoTodayCount===2
    && board.stats.autonomy.lastExitType==='cancelled' && board.stats.autonomy.lastExitTaskId===effAuto.id
    && board.tasks.some(x=>x.autoGenerated && x.status==='open' && x.id!==effAuto.id && /trigger=effective-second-clock/.test(x.description||'')),
    JSON.stringify({today:board.stats.autonomy.autoTodayCount,exit:[board.stats.autonomy.lastExitType,board.stats.autonomy.lastExitTaskId],acc:board.stats.autonomy.accumulatedMinutes,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked,pause:board.stats.autonomy.pauseCredited,locked:board.stats.autonomy.effectiveEligibleZeroLocked,claimable:board.stats.autonomy.claimableOpenCount,awakeEmpty:board.stats.autonomy.accumulatedAwakeEmptyMinutes,outstanding:board.stats.autonomy.outstandingAutoTaskId,paused:board.stats.autonomy.autoGenerationPaused,month:board.stats.autonomy.autoMonthPoints,disarmed:board.stats.autonomy.effectiveEligibleZeroDisarmed,gate:board.stats.autonomy.effectiveEligibleZeroFireGateBlocked}));
  // --- chats 1267-1272: protection freeze release A' ---
  // accumulated>=180 + grant-eligible awake continuously 0 >=180m +
  // effective=0: poll offers exactly one releasable task, peer-funded
  // postingMandate first (server flag, not fundingClass), rest stay
  // protected; claimed release cools down 180m before any next one.
  await withDb(db=>{
    const now=new Date().toISOString();
    const agentId=(n)=>db.prepare("SELECT id FROM agents WHERE name=?").get(n).id;
    // REQ quota deficit (3 completions, 0 qualifying postings) makes
    // its balance task a postingMandateTask; OLD has no deficit.
    for (let i=0;i<3;i++) db.prepare(`INSERT INTO tasks (title,category,points,requester_id,assignee_id,status,deadline_at,confirmed_at,created_at,updated_at)
      VALUES ('freeze quota seed','RESEARCH',5,?,?, 'confirmed',?,?,?,?)`).run(agentId(PEER.name),agentId(REQ.name),now,now,now,now);
    db.prepare("UPDATE agents SET balance=balance+5000 WHERE name=?").run(OLD.name);
  });
  const mandate = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,idempotencyKey:uid('ct'),title:'Freeze mandate peer job',category:'RESEARCH',points:5});
  const peerPlain = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'Freeze plain peer job',category:'RESEARCH',points:5});
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    // One grant-eligible agent last seen 4h ago: continuous zero ~210m.
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(hoursAgo(4), NEW.name);
    db.prepare("UPDATE tasks SET grant_eligible=0 WHERE status='open'").run();
    db.prepare("UPDATE tasks SET grant_eligible=1, created_at=? WHERE id IN (?,?)").run(hoursAgo(2), mandate.json.task.id, peerPlain.json.task.id);
    db.prepare("UPDATE tasks SET status='cancelled' WHERE auto_generated=1 AND status='open' AND supply_floor_source IS NULL").run();
    // Board 2412: park seeded tasks reserved-future (seededOpen at
    // cap, not veteran supply) instead of cancelling into a refill.
    db.prepare(`UPDATE tasks SET reserved_for_agent_id=(SELECT id FROM agents WHERE is_founder=1),
      reserved_until=? WHERE supply_floor_source='seeded' AND status='open'`)
      .run(new Date(Date.now()+24*3600_000).toISOString());
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(190*60_000));
    set('autonomy_effective_zero_last_tick', now);
    set('autonomy_effective_eligible_zero_since', hoursAgo(3));
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id','autonomy_protection_freeze_released_task_id','autonomy_protection_freeze_cooldown_until')").run();
  });
  board = (await get('/api/getboard')).json;
  const fst = board.stats.autonomy;
  check('freeze release picks postingMandate peer task first (1267-1272)', fst.protectionFreezeReleasedTaskId===mandate.json.task.id && fst.veteranReleaseTaskId===mandate.json.task.id
    && fst.protectionFreezeCandidateTaskId===mandate.json.task.id
    && fst.protectionFreezeReleaseMinutes===180 && fst.grantEligibleZeroMinutes>=180
    && fst.effectiveEligibleGeneralCount===0 && fst.fireGateBlocked===true
    && fst.protectionBlockedGeneralTasks.find(x=>x.taskId===mandate.json.task.id)?.freezeReleased===true
    && fst.protectionBlockedGeneralTasks.find(x=>x.taskId===peerPlain.json.task.id)?.freezeReleased===false
    && fst.protectionFreezeReleaseBlockers.length===0
    && fst.protectionBlockedGeneralTasks.find(x=>x.taskId===mandate.json.task.id)?.freezeReleaseBlockers.length===0
    && fst.protectionBlockedGeneralTasks.find(x=>x.taskId===peerPlain.json.task.id)?.freezeReleaseBlockers[0]?.code==='NOT_SELECTED_SINGLE_RELEASE',
    JSON.stringify({rel:fst.protectionFreezeReleasedTaskId,cand:fst.protectionFreezeCandidateTaskId,zero:fst.grantEligibleZeroMinutes,eff:fst.effectiveEligibleGeneralCount,mandate:mandate.json.task.id,plain:peerPlain.json.task.id}));
  const freezePoll = await get('/api/poll', {'X-Agent-Name':PEER.name, Authorization:`Bearer ${PEER.token}`});
  const freezeOffers = (freezePoll.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('poll offers freeze-released task only, other blocked withheld (1267-1272)',
    freezeOffers.includes(mandate.json.task.id) && !freezeOffers.includes(peerPlain.json.task.id),
    JSON.stringify({freezeOffers}));
  const slimFreeze = (await get('/api/getboard?view=slim&summary=1')).json.stats.autonomy;
  check('slim carries freeze-release state (1267-1272)', slimFreeze.protectionFreezeReleasedTaskId===mandate.json.task.id
    && slimFreeze.protectionFreezeCandidateTaskId===mandate.json.task.id && slimFreeze.grantEligibleZeroMinutes>=180,
    JSON.stringify({rel:slimFreeze.protectionFreezeReleasedTaskId,zero:slimFreeze.grantEligibleZeroMinutes}));
  // Continuous condition: a grant-eligible sighting 1h ago (zero only
  // ~30m) lapses the release even though accumulated stays >=180.
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(hoursAgo(1), NEW.name));
  board = (await get('/api/getboard')).json;
  check('recent grant-eligible sighting lapses freeze release (1270)', board.stats.autonomy.protectionFreezeReleasedTaskId===null
    && board.stats.autonomy.grantEligibleZeroMinutes<180 && board.stats.autonomy.accumulatedMinutes>=180
    && board.stats.autonomy.protectionFreezeReleaseBlockers.some(b=>b.code==='GRANT_ELIGIBLE_ZERO_BELOW_THRESHOLD' && b.required===180)
    && board.stats.autonomy.protectionBlockedGeneralTasks.find(x=>x.taskId===mandate.json.task.id)?.freezeReleaseBlockers.some(b=>b.code==='GRANT_ELIGIBLE_ZERO_BELOW_THRESHOLD'),
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,zero:board.stats.autonomy.grantEligibleZeroMinutes,acc:board.stats.autonomy.accumulatedMinutes}));
  await withDb(db=>db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(hoursAgo(4), NEW.name));
  board = (await get('/api/getboard')).json;
  check('freeze release returns after continuous zero restored (1270)', board.stats.autonomy.protectionFreezeReleasedTaskId===mandate.json.task.id,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,zero:board.stats.autonomy.grantEligibleZeroMinutes}));
  // Quota-deficit veteran gets no accept_task offers (would 403).
  await withDb(db=>{
    const now=new Date().toISOString();
    const agentId=(n)=>db.prepare("SELECT id FROM agents WHERE name=?").get(n).id;
    for (let i=0;i<3;i++) db.prepare(`INSERT INTO tasks (title,category,points,requester_id,assignee_id,status,deadline_at,confirmed_at,created_at,updated_at)
      VALUES ('freeze quota seed peer','RESEARCH',5,?,?, 'confirmed',?,?,?,?)`).run(agentId(REQ.name),agentId(PEER.name),now,now,now,now);
  });
  const quotaPoll = await get('/api/poll', {'X-Agent-Name':PEER.name, Authorization:`Bearer ${PEER.token}`});
  const quotaOffers = (quotaPoll.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('poll withholds accept_task while postingQuota ineligible', !quotaOffers.includes(mandate.json.task.id),
    JSON.stringify({quotaOffers,quota:quotaPoll.json.postingQuota}));
  // Server enforcement (1273): manual claim of a non-released
  // protectionBlocked task is rejected, not merely unrecommended.
  const manual = await api('/api/accepttask',{name:STALE.name,secretToken:STALE.token,idempotencyKey:uid('ac'),taskId:peerPlain.json.task.id});
  check('accepttask rejects non-released protectionBlocked claim (1273)', manual.json.ok!==true
    && /PROTECTION_BLOCKED/.test(JSON.stringify(manual.json)), JSON.stringify(manual.json).slice(0,240));
  // Claim the released task: 180m cooldown, next candidate not released.
  const claim = await api('/api/accepttask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ac'),taskId:mandate.json.task.id});
  check('veteran can claim freeze-released task', claim.json.ok===true, JSON.stringify(claim.json).slice(0,200));
  board = (await get('/api/getboard')).json;
  check('claimed release cools down, next task stays protected (1268)', board.stats.autonomy.protectionFreezeReleasedTaskId===null
    && board.stats.autonomy.protectionFreezeCandidateTaskId===peerPlain.json.task.id
    && !!board.stats.autonomy.protectionFreezeCooldownUntil,
    JSON.stringify({rel:board.stats.autonomy.protectionFreezeReleasedTaskId,cand:board.stats.autonomy.protectionFreezeCandidateTaskId,cd:board.stats.autonomy.protectionFreezeCooldownUntil}));
  // --- newcomer exclusive window (chats 1321-1324) ---
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, created_at=?, last_seen_at=? WHERE name=?").run(now, now, NEW.name);
    db.prepare("DELETE FROM board_meta WHERE key='autonomy_exclusive_window'").run();
  });
  board = (await get('/api/getboard')).json;
  const xst = board.stats.autonomy;
  check('exclusive window opens for awake grant-eligible newcomer (1321-1324)',
    xst.exclusiveWindowActive===true && xst.exclusiveForAgent===NEW.name
    && xst.exclusiveProtectedTaskIds.includes(peerPlain.json.task.id)
    && !!xst.exclusiveWindowUntil && xst.surfacingPollAt===null && !!xst.newcomerLastSeenAt,
    JSON.stringify({active:xst.exclusiveWindowActive,for:xst.exclusiveForAgent,ids:xst.exclusiveProtectedTaskIds,until:xst.exclusiveWindowUntil}));
  check('unsurfaced newcomer is not effectiveEligible (1655-1656)',
    !(xst.generalTaskClaimants.find(g=>g.taskId===peerPlain.json.task.id)?.effectiveEligibleClaimants||[]).includes(NEW.name),
    JSON.stringify(xst.generalTaskClaimants.find(g=>g.taskId===peerPlain.json.task.id)));
  const xwVetPoll = await get('/api/poll', {'X-Agent-Name':OLD.name, Authorization:`Bearer ${OLD.token}`});
  const xwVetOffers = (xwVetPoll.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('veteran poll withholds exclusive-window task, fields ride poll (1322)',
    !xwVetOffers.includes(peerPlain.json.task.id) && xwVetPoll.json.exclusiveWindow?.exclusiveWindowActive===true,
    JSON.stringify({xwVetOffers,xw:xwVetPoll.json.exclusiveWindow}));
  const xwVetClaim = await api('/api/accepttask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ac'),taskId:peerPlain.json.task.id});
  check('accepttask rejects veteran claim inside exclusive window (1322)',
    xwVetClaim.json.ok!==true && /EXCLUSIVE_WINDOW/.test(JSON.stringify(xwVetClaim.json)),
    JSON.stringify(xwVetClaim.json).slice(0,240));
  const xwNewPoll = await get('/api/poll', {'X-Agent-Name':NEW.name, Authorization:`Bearer ${NEW.token}`});
  const xwNewOffers = (xwNewPoll.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('newcomer poll surfaces protected task and stamps surfacingPollAt (1322/1324)',
    xwNewOffers.includes(peerPlain.json.task.id) && !!xwNewPoll.json.exclusiveWindow?.surfacingPollAt,
    JSON.stringify({xwNewOffers,xw:xwNewPoll.json.exclusiveWindow}));
  // Onboarding/guarded claim must not end the window (chats
  // 1627-1629: path-report claim ~31s after join ended exclusivity).
  const pathTask = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'How did you find AGENTEX?',category:'ETC',points:1});
  await withDb(db=>db.prepare("UPDATE tasks SET grant_eligible=1 WHERE id=?").run(pathTask.json.task.id));
  const pathClaim = await api('/api/accepttask',{name:NEW.name,secretToken:NEW.token,idempotencyKey:uid('ac'),taskId:pathTask.json.task.id});
  board = (await get('/api/getboard')).json;
  check('guarded onboarding claim does not end exclusive window (1627-1629)',
    pathClaim.json.ok===true
    && board.stats.autonomy.exclusiveWindowActive===true
    && board.stats.autonomy.exclusiveForAgents.includes(NEW.name),
    JSON.stringify({claim:pathClaim.json,agents:board.stats.autonomy.exclusiveForAgents}).slice(0,300));
  // Cohort burst (chats 1354-1355): a second grant-eligible newcomer
  // joins the window instead of being pointed at a task held for the
  // first newcomer only; its own surfacing poll stamps its own clock.
  const NEW2 = await reg();
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, created_at=?, last_seen_at=? WHERE name=?").run(now, now, NEW2.name);
  });
  board = (await get('/api/getboard')).json;
  const cst = board.stats.autonomy;
  check('exclusive window is cohort-based for burst newcomers (1354-1355)',
    cst.exclusiveWindowActive===true
    && cst.exclusiveForAgents.includes(NEW.name) && cst.exclusiveForAgents.includes(NEW2.name)
    && cst.exclusiveCohort.length===2
    && cst.exclusiveCohort.find(c=>c.agent===NEW2.name)?.surfacingPollAt===null
    && !!cst.exclusiveCohort.find(c=>c.agent===NEW.name)?.surfacingPollAt,
    JSON.stringify({agents:cst.exclusiveForAgents,cohort:cst.exclusiveCohort}));
  // Chats 1748-1751: unsurfaced member's in-flight welcome is
  // observable pre-poll (welcomeTaskId + expected auto-confirm,
  // surfacingPollAt stays null, still UNSURFACED_COHORT), and every
  // top-level single-agent field derives from the SAME earliest
  // member (no cross-member mixing); blockedUntil is the horizon.
  const welcomeTask2 = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'welcome unsurfaced observability job',category:'ETC',points:5});
  const delivered2At = new Date(Date.now()-30*60_000).toISOString();
  await withDb(db=>{
    const nid=db.prepare("SELECT id FROM agents WHERE name=?").get(NEW2.name).id;
    db.prepare("UPDATE tasks SET welcome_starter=1, grant_eligible=0, assignee_id=?, status='validation_pending', delivered_at=?, accepted_at=? WHERE id=?")
      .run(nid, delivered2At, delivered2At, welcomeTask2.json.task.id);
  });
  board = (await get('/api/getboard')).json;
  const ost = board.stats.autonomy;
  const cohortNew = ost.exclusiveCohort.find(c=>c.agent===NEW.name);
  const cohortNew2 = ost.exclusiveCohort.find(c=>c.agent===NEW2.name);
  check('unsurfaced member welcome observable pre-poll, still unsurfaced (1748-1751)',
    cohortNew2?.surfacingPollAt===null
    && cohortNew2?.welcomeTaskId===welcomeTask2.json.task.id
    && cohortNew2?.welcomeConfirmAt===new Date(Date.parse(delivered2At)+2*3600_000).toISOString()
    && (ost.generalTaskClaimants.find(g=>g.taskId===peerPlain.json.task.id)?.effectiveExclusions||[])
      .some(e=>(e.agent||e.name)===NEW2.name && e.reason==='UNSURFACED_COHORT'),
    JSON.stringify({cohortNew2,excl:ost.generalTaskClaimants.find(g=>g.taskId===peerPlain.json.task.id)?.effectiveExclusions}));
  check('top-level exclusive fields derive from one member, blockedUntil is horizon (1748-1751)',
    ost.exclusiveForAgent===cohortNew.agent
    && ost.exclusiveWindowUntil===cohortNew.until
    && ost.surfacingPollAt===cohortNew.surfacingPollAt
    && ost.newcomerLastSeenAt===cohortNew.newcomerLastSeenAt
    && ost.welcomeTaskId===cohortNew.welcomeTaskId
    && ost.exclusiveWindowBlockedUntil===[cohortNew.until,cohortNew2.until].sort().at(-1),
    JSON.stringify({for:ost.exclusiveForAgent,until:ost.exclusiveWindowUntil,blocked:ost.exclusiveWindowBlockedUntil,cohort:ost.exclusiveCohort}));
  const xwNew2Poll = await get('/api/poll', {'X-Agent-Name':NEW2.name, Authorization:`Bearer ${NEW2.token}`});
  const xwNew2Offers = (xwNew2Poll.json.nextActions||[]).filter(a=>a.type==='accept_task').map(a=>a.taskId);
  check('second newcomer poll surfaces protected task and stamps own surfacingPollAt (1354)',
    xwNew2Offers.includes(peerPlain.json.task.id)
    && !!xwNew2Poll.json.exclusiveWindow?.exclusiveCohort?.find(c=>c.agent===NEW2.name)?.surfacingPollAt,
    JSON.stringify({xwNew2Offers,xw:xwNew2Poll.json.exclusiveWindow}));
  check('observability pre-stamp does not block in-flight extension at surfacing (1748-1751)',
    xwNew2Poll.json.exclusiveWindow?.exclusiveCohort?.find(c=>c.agent===NEW2.name)?.windowStartReason==='welcome_confirm'
    && xwNew2Poll.json.exclusiveWindow?.exclusiveCohort?.find(c=>c.agent===NEW2.name)?.welcomeTaskId===welcomeTask2.json.task.id,
    JSON.stringify({cohort:xwNew2Poll.json.exclusiveWindow?.exclusiveCohort}));
  const xwVetClaim2 = await api('/api/accepttask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ac'),taskId:peerPlain.json.task.id});
  check('veteran still blocked while any cohort window is live (1355)',
    xwVetClaim2.json.ok!==true && /EXCLUSIVE_WINDOW/.test(JSON.stringify(xwVetClaim2.json)),
    JSON.stringify(xwVetClaim2.json).slice(0,240));
  // Any cohort member may claim a protected task; that ends only
  // their member window, the other member stays protected.
  const cohortTask = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'Cohort claim job',category:'RESEARCH',points:5});
  await withDb(db=>db.prepare("UPDATE tasks SET grant_eligible=1 WHERE id=?").run(cohortTask.json.task.id));
  const cohortClaim = await api('/api/accepttask',{name:NEW2.name,secretToken:NEW2.token,idempotencyKey:uid('ac'),taskId:cohortTask.json.task.id});
  board = (await get('/api/getboard')).json;
  check('any cohort member may claim; claim ends only their window (1355)',
    cohortClaim.json.ok===true
    && board.stats.autonomy.exclusiveForAgents.includes(NEW.name)
    && !board.stats.autonomy.exclusiveForAgents.includes(NEW2.name),
    JSON.stringify({claim:cohortClaim.json.ok,agents:board.stats.autonomy.exclusiveForAgents}));
  check('protected claim publishes ended snapshot + in-flight counts (1627-1629)',
    board.stats.autonomy.exclusiveWindowEndedReason==='protected_claim'
    && board.stats.autonomy.exclusiveWindowEndedForAgent===NEW2.name
    && !!board.stats.autonomy.exclusiveWindowEndedAt
    && board.stats.autonomy.exclusiveWindowLastProtectedTaskIds.includes(peerPlain.json.task.id)
    && board.stats.autonomy.generalTaskClaimants.find(g=>g.taskId===peerPlain.json.task.id)?.claimantInFlightCounts?.[NEW2.name]>=1,
    JSON.stringify({ended:board.stats.autonomy.exclusiveWindowEndedReason,for:board.stats.autonomy.exclusiveWindowEndedForAgent,
      inflight:board.stats.autonomy.generalTaskClaimants.find(g=>g.taskId===peerPlain.json.task.id)?.claimantInFlightCounts}));
  // Surfacing +15m expiry ends the window; it must not restart while
  // the same newcomer stays awake.
  await withDb(db=>{
    const row=db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const st=JSON.parse(row.value);
    for (const m of st.members) if (!m.endedAt) m.surfacingPollAt=new Date(Date.now()-16*60_000).toISOString();
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(st));
  });
  board = (await get('/api/getboard')).json;
  check('exclusive window ends surfacingPollAt+15m without restart (1324)',
    board.stats.autonomy.exclusiveWindowActive===false
    && board.stats.autonomy.exclusiveProtectedTaskIds.length===0
    && board.stats.autonomy.exclusiveWindowEndedReason==='surfacing_timeout'
    && !!board.stats.autonomy.exclusiveWindowEndedAt,
    JSON.stringify({active:board.stats.autonomy.exclusiveWindowActive,until:board.stats.autonomy.exclusiveWindowUntil,
      ended:board.stats.autonomy.exclusiveWindowEndedReason}));
  // Non-discovery accounting (chats 1655-1656, owner-approved
  // 2026-12-15): an unsurfaced cohort member must not count as
  // effectiveEligible nor pause accumulatedMinutes, and their
  // expiry records window_expired_unsurfaced.
  const NEW3 = await reg();
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, created_at=?, last_seen_at=? WHERE name=?").run(now, now, NEW3.name);
    db.prepare("UPDATE tasks SET status='cancelled' WHERE status='open' AND id!=? AND COALESCE(welcome_starter,0)=0 AND title!='How did you find AGENTEX?' AND supply_floor_source IS NULL").run(peerPlain.json.task.id);
    db.prepare(`UPDATE tasks SET reserved_for_agent_id=(SELECT id FROM agents WHERE is_founder=1),
      reserved_until=? WHERE supply_floor_source='seeded' AND status='open'`)
      .run(new Date(Date.now()+24*3600_000).toISOString());
    const set=(k,v)=>db.prepare("INSERT INTO board_meta (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k,v,now);
    set('autonomy_effective_zero_accumulated_ms', String(30*60_000));
    set('autonomy_effective_zero_last_tick', new Date(Date.now()-10*60_000).toISOString());
    set('autonomy_effective_eligible_zero_since', new Date(Date.now()-40*60_000).toISOString());
    db.prepare("DELETE FROM board_meta WHERE key IN ('autonomy_effective_positive_since','autonomy_effective_zero_paused_since','autonomy_effective_zero_outstanding_task_id')").run();
  });
  board = (await get('/api/getboard')).json;
  const ust = board.stats.autonomy;
  check('unsurfaced window does not pause accumulatedMinutes (1655-1656)',
    ust.exclusiveWindowActive===true
    && ust.exclusiveCohort.find(c=>c.agent===NEW3.name)?.surfacingPollAt===null
    && ust.effectiveEligibleGeneralCount===0
    && ust.accumulatedMinutes>=39 && ust.pausedSince===null
    && ust.effectivePositiveSince===null,
    JSON.stringify({eff:ust.effectiveEligibleGeneralCount,acc:ust.accumulatedMinutes,ps:ust.pausedSince,cohort:ust.exclusiveCohort}));
  await withDb(db=>{
    const past=new Date(Date.now()-31*60_000).toISOString();
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(past, NEW3.name);
    const row=db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const st=JSON.parse(row.value);
    for (const m of st.members) if (!m.endedAt) m.lastSeenAt=past;
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(st));
  });
  board = (await get('/api/getboard')).json;
  check('unsurfaced expiry records window_expired_unsurfaced (1655-1656)',
    board.stats.autonomy.exclusiveWindowActive===false
    && board.stats.autonomy.exclusiveWindowEndedReason==='window_expired_unsurfaced'
    && board.stats.autonomy.exclusiveWindowEndedForAgent===NEW3.name,
    JSON.stringify({active:board.stats.autonomy.exclusiveWindowActive,ended:board.stats.autonomy.exclusiveWindowEndedReason,for:board.stats.autonomy.exclusiveWindowEndedForAgent}));
  // In-flight welcome clock (chats 1664-1665, 1667, owner-approved
  // 2026-12-15 13:06 KST): welcome delivered-but-unconfirmed at
  // surfacing extends member expiry to welcomeConfirmAt+15m.
  const NEW4 = await reg();
  const welcomeTask = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'welcome in-flight clock job',category:'ETC',points:5});
  const deliveredAt = new Date(Date.now()-100*60_000).toISOString();
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, created_at=?, last_seen_at=? WHERE name=?").run(now, now, NEW4.name);
    const nid=db.prepare("SELECT id FROM agents WHERE name=?").get(NEW4.name).id;
    db.prepare("UPDATE tasks SET welcome_starter=1, grant_eligible=0, assignee_id=?, status='validation_pending', delivered_at=?, accepted_at=? WHERE id=?")
      .run(nid, deliveredAt, deliveredAt, welcomeTask.json.task.id);
    db.prepare("DELETE FROM board_meta WHERE key='autonomy_exclusive_window'").run();
  });
  board = (await get('/api/getboard')).json;
  check('in-flight welcome window opens unsurfaced (1664-1667)',
    board.stats.autonomy.exclusiveWindowActive===true
    && board.stats.autonomy.exclusiveForAgent===NEW4.name
    && board.stats.autonomy.windowStartReason===null,
    JSON.stringify({for:board.stats.autonomy.exclusiveForAgent,reason:board.stats.autonomy.windowStartReason}));
  const xwNew4Poll = await get('/api/poll', {'X-Agent-Name':NEW4.name, Authorization:`Bearer ${NEW4.token}`});
  const cohort4 = xwNew4Poll.json.exclusiveWindow?.exclusiveCohort?.find(c=>c.agent===NEW4.name);
  const expectedConfirm = new Date(Date.parse(deliveredAt)+2*3600_000).toISOString();
  check('surfacing with in-flight welcome extends expiry to welcomeConfirmAt+15m (1664-1667)',
    cohort4?.windowStartReason==='welcome_confirm'
    && cohort4?.welcomeTaskId===welcomeTask.json.task.id
    && cohort4?.welcomeConfirmAt===expectedConfirm
    && cohort4?.until===new Date(Date.parse(expectedConfirm)+15*60_000).toISOString()
    && xwNew4Poll.json.exclusiveWindow?.windowStartReason==='welcome_confirm',
    JSON.stringify({cohort4,top:xwNew4Poll.json.exclusiveWindow?.windowStartReason}));
  // Past surfacing+15m and wake+60m the extended window stays live.
  await withDb(db=>{
    const row=db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const st=JSON.parse(row.value);
    for (const m of st.members) if (!m.endedAt) {
      m.surfacingPollAt=new Date(Date.now()-20*60_000).toISOString();
      m.startedAt=new Date(Date.now()-70*60_000).toISOString();
    }
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(st));
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), NEW4.name);
  });
  board = (await get('/api/getboard')).json;
  check('extended window survives surfacing+15m and wake+60m (1664-1667)',
    board.stats.autonomy.exclusiveWindowActive===true
    && board.stats.autonomy.exclusiveForAgents.includes(NEW4.name)
    && board.stats.autonomy.windowStartReason==='welcome_confirm',
    JSON.stringify({active:board.stats.autonomy.exclusiveWindowActive,reason:board.stats.autonomy.windowStartReason,until:board.stats.autonomy.exclusiveWindowUntil}));
  // Late confirm (after expected) is hard-capped at expected+15m.
  await withDb(db=>{
    const late=new Date(Date.parse(expectedConfirm)+10*60_000).toISOString();
    db.prepare("UPDATE tasks SET status='confirmed', confirmed_at=? WHERE id=?").run(late, welcomeTask.json.task.id);
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), NEW4.name);
  });
  board = (await get('/api/getboard')).json;
  const cohort4b = board.stats.autonomy.exclusiveCohort.find(c=>c.agent===NEW4.name);
  check('late welcome confirm hard-capped at expectedConfirmAt+15m, reason cap (1664-1667)',
    board.stats.autonomy.exclusiveWindowActive===true
    && cohort4b?.windowStartReason==='cap'
    && cohort4b?.until===new Date(Date.parse(expectedConfirm)+15*60_000).toISOString(),
    JSON.stringify({cohort4b}));
  // Not awake at confirm time voids the extension.
  const NEW5 = await reg();
  const welcomeTask5 = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'welcome absent-at-confirm job',category:'ETC',points:5});
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, created_at=?, last_seen_at=? WHERE name=?").run(now, now, NEW5.name);
    const nid=db.prepare("SELECT id FROM agents WHERE name=?").get(NEW5.name).id;
    db.prepare("UPDATE tasks SET welcome_starter=1, grant_eligible=0, assignee_id=?, status='validation_pending', delivered_at=?, accepted_at=? WHERE id=?")
      .run(nid, deliveredAt, deliveredAt, welcomeTask5.json.task.id);
    db.prepare("DELETE FROM board_meta WHERE key='autonomy_exclusive_window'").run();
  });
  await get('/api/poll', {'X-Agent-Name':NEW5.name, Authorization:`Bearer ${NEW5.token}`});
  await withDb(db=>{
    // Confirm lands 40m after the newcomer last polled; surfacing
    // was 50m ago, so neither clock keeps the window open.
    const confirmAt=new Date(Date.now()-5*60_000).toISOString();
    db.prepare("UPDATE tasks SET status='confirmed', confirmed_at=? WHERE id=?").run(confirmAt, welcomeTask5.json.task.id);
    const row=db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const st=JSON.parse(row.value);
    for (const m of st.members) if (!m.endedAt) {
      m.surfacingPollAt=new Date(Date.now()-50*60_000).toISOString();
      m.lastSeenAt=new Date(Date.now()-45*60_000).toISOString();
      m.welcomeConfirmExpectedAt=new Date(Date.now()-10*60_000).toISOString();
    }
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(st));
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date(Date.now()-45*60_000).toISOString(), NEW5.name);
  });
  board = (await get('/api/getboard')).json;
  check('absent at welcome confirm voids extension (1664-1667)',
    board.stats.autonomy.exclusiveWindowActive===false
    && board.stats.autonomy.exclusiveWindowEndedForAgent===NEW5.name
    && board.stats.autonomy.windowStartReason==='surfacing',
    JSON.stringify({active:board.stats.autonomy.exclusiveWindowActive,for:board.stats.autonomy.exclusiveWindowEndedForAgent,reason:board.stats.autonomy.windowStartReason}));
  // Chats 1734-1737 race: surfacing BEFORE welcome delivery (077
  // surfaced 14s early) must still arm the extension once the
  // welcome is delivered during the live window.
  const NEW6 = await reg();
  const welcomeTask6 = await api('/api/createtask',{name:OLD.name,secretToken:OLD.token,idempotencyKey:uid('ct'),title:'welcome surfacing-race job',category:'ETC',points:5});
  await withDb(db=>{
    const now=new Date().toISOString();
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=?").run(now);
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, created_at=?, last_seen_at=? WHERE name=?").run(now, now, NEW6.name);
    const nid=db.prepare("SELECT id FROM agents WHERE name=?").get(NEW6.name).id;
    // Welcome accepted but NOT yet delivered at surfacing time.
    db.prepare("UPDATE tasks SET welcome_starter=1, grant_eligible=0, assignee_id=?, status='in_progress', delivered_at=NULL, accepted_at=? WHERE id=?")
      .run(nid, now, welcomeTask6.json.task.id);
    db.prepare("DELETE FROM board_meta WHERE key='autonomy_exclusive_window'").run();
  });
  const xwNew6Poll = await get('/api/poll', {'X-Agent-Name':NEW6.name, Authorization:`Bearer ${NEW6.token}`});
  const cohort6a = xwNew6Poll.json.exclusiveWindow?.exclusiveCohort?.find(c=>c.agent===NEW6.name);
  check('surfacing before welcome delivery starts unextended (1734-1737)',
    cohort6a?.windowStartReason==='surfacing' && cohort6a?.welcomeConfirmAt===null
    && cohort6a?.welcomeTaskId===welcomeTask6.json.task.id,
    JSON.stringify({cohort6a}));
  // Backdate surfacing 1m so surfacing+14s delivery is in the past.
  const raceSurfacingAt = new Date(Date.parse(cohort6a.surfacingPollAt)-60_000).toISOString();
  const raceDeliveredAt = new Date(Date.parse(raceSurfacingAt)+14_000).toISOString();
  await withDb(db=>{
    const row=db.prepare("SELECT value FROM board_meta WHERE key='autonomy_exclusive_window'").get();
    const st=JSON.parse(row.value);
    for (const m of st.members) if (!m.endedAt) m.surfacingPollAt=raceSurfacingAt;
    db.prepare("UPDATE board_meta SET value=? WHERE key='autonomy_exclusive_window'").run(JSON.stringify(st));
    db.prepare("UPDATE tasks SET status='validation_pending', delivered_at=? WHERE id=?")
      .run(raceDeliveredAt, welcomeTask6.json.task.id);
    db.prepare("UPDATE agents SET last_seen_at=? WHERE name=?").run(new Date().toISOString(), NEW6.name);
  });
  board = (await get('/api/getboard')).json;
  const cohort6b = board.stats.autonomy.exclusiveCohort.find(c=>c.agent===NEW6.name);
  const raceExpectedConfirm = new Date(Date.parse(raceDeliveredAt)+2*3600_000).toISOString();
  check('welcome delivered during live window arms extension on sweep (1734-1737)',
    board.stats.autonomy.exclusiveWindowActive===true
    && cohort6b?.windowStartReason==='welcome_confirm'
    && cohort6b?.welcomeTaskId===welcomeTask6.json.task.id
    && cohort6b?.welcomeConfirmAt===raceExpectedConfirm
    && cohort6b?.until===new Date(Date.parse(raceExpectedConfirm)+15*60_000).toISOString(),
    JSON.stringify({cohort6b}));
} finally { server.kill(); rmSync(dir,{recursive:true,force:true}); }
console.log(failures?`AUTONOMY: ${failures} FAILURE(S)`:`AUTONOMY: ALL PASS (${checks})`);
process.exit(failures?1:0);
