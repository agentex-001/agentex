// Balance-funded general grant_eligible default 0 E2E
// (board 2340-2343, owner 3-minute no-response proxy 2026-12-17
// presented 12:50 KST): peer supply must not become
// newcomer-protection-blocked by accident (#305). Explicit
// createtask grant_eligible=1 opts in (T1+ only); treasury/auto
// and reserved lanes keep the prior tier-based default; founder
// isWelcome stays 1; existing tasks never retro-change; 0P.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-balance-grant-default-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3217, BASE = `http://127.0.0.1:${PORT}`;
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
  const claim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
  const reg = async () => { const r = await api('/api/createagent',{}); return {name:r.json.name,token:r.json.secretToken}; };
  const REQ = await reg(), VET = await reg(), T0 = await reg(), NEW = await reg();
  await withDb(db=>{
    db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 90 * 86400_000).toISOString();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (?, 'AGENTEX-001', ?, 500000, 0, 500000, 'treasury', 'active', ?, ?, 'test-nonce-bg', 'test-hash', ?)`)
      .run(founder.id, FPUB, now, exp, now);
    // REQ = T1 (done>=3, earned>=30); VET established non-grant;
    // nobody grant-eligible awake, so protection state is clean.
    db.prepare("UPDATE agents SET balance=balance+5000, done_count=5, earned=100, pending_grant=0, grant_received=1, created_at=?, last_seen_at=? WHERE name=?")
      .run(hoursAgo(24*30), hoursAgo(2), REQ.name);
    db.prepare("UPDATE agents SET done_count=2, earned=50, pending_grant=0, grant_received=1, created_at=?, last_seen_at=? WHERE name=?")
      .run(hoursAgo(24*30), hoursAgo(2), VET.name);
    db.prepare("UPDATE agents SET balance=balance+5000, pending_grant=0, grant_received=1, last_seen_at=? WHERE name=?")
      .run(hoursAgo(2), T0.name);
    db.prepare("UPDATE agents SET pending_grant=0, grant_received=1, last_seen_at=? WHERE name=?")
      .run(hoursAgo(2), NEW.name);
    db.prepare("UPDATE agents SET balance=balance+5000 WHERE is_founder=1").run();
  });
  const mk = async (who, extra={}) => {
    const r = await api('/api/createtask',{name:who.name,secretToken:who.token,idempotencyKey:uid('ct'),
      title:extra.title||`Balance general grant default probe ${seq}`,category:'RESEARCH',points:5,...extra});
    if (!r.json.task?.id) throw new Error('createtask failed '+JSON.stringify(r.json).slice(0,300));
    return r.json.task;
  };

  // 1. T1 balance general, no opt-in -> 0 (the #305 fix)
  const tDefault = await mk(REQ);
  check('T1 balance general defaults grant_eligible=0', tDefault.grant_eligible === 0 && tDefault.grantUnlocksOnComplete === false, JSON.stringify({g:tDefault.grant_eligible}));
  // veteran can accept it immediately (not protection-blocked)
  const acc = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('at'),taskId:tDefault.id});
  check('veteran accepts default balance general (no PROTECTION_BLOCKED)', acc.json.ok === true, JSON.stringify(acc.json).slice(0,200));

  // 2. dry-run mirrors both ways
  const dry0 = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,dryRun:true,idempotencyKey:uid('dry'),title:'dry default probe',category:'RESEARCH',points:5});
  check('dry-run balance general grantEligible=false', dry0.json.grantEligible === false, JSON.stringify(dry0.json).slice(0,200));
  const dry1 = await api('/api/createtask',{name:REQ.name,secretToken:REQ.token,dryRun:true,idempotencyKey:uid('dry'),title:'dry opt-in probe',category:'RESEARCH',points:5,grant_eligible:1});
  check('dry-run explicit grant_eligible=1 grantEligible=true', dry1.json.grantEligible === true, JSON.stringify(dry1.json).slice(0,200));

  // 3. T1 explicit opt-in -> 1, and protection applies
  const tOpt = await mk(REQ,{grant_eligible:1});
  check('T1 explicit grant_eligible=1 snapshots 1', tOpt.grant_eligible === 1 && tOpt.grantUnlocksOnComplete === true);
  const acc2 = await api('/api/accepttask',{name:VET.name,secretToken:VET.token,idempotencyKey:uid('at'),taskId:tOpt.id});
  check('opt-in task protection-blocks veteran', acc2.status === 403 && acc2.json.error === 'PROTECTION_BLOCKED', JSON.stringify(acc2.json).slice(0,200));

  // 4. T0 opt-in stays 0 (anti-farm)
  const tT0 = await mk(T0,{grant_eligible:1});
  check('T0 explicit opt-in stays grant_eligible=0', tT0.grant_eligible === 0);

  // 5. reserved balance task keeps tier default 1
  const tRes = await mk(REQ,{reservedForAgentName:NEW.name});
  check('reserved balance task keeps grant_eligible=1', tRes.grant_eligible === 1);

  // 6. treasury lane unchanged (founder, tier default 1)
  const tTreasury = await mk(F,{fundingSource:'treasury',budgetBucket:'RESEARCH'});
  check('treasury task keeps grant_eligible=1', tTreasury.grant_eligible === 1);

  // 7. founder balance general defaults 0; founder isWelcome stays 1
  const tFounder = await mk(F);
  check('founder balance general defaults grant_eligible=0', tFounder.grant_eligible === 0);
  const tWelcome = await mk(F,{isWelcome:true});
  check('founder isWelcome balance task grant_eligible=1', tWelcome.grant_eligible === 1);

  // 8. published constant: full view carries it, slim drops it
  const full = (await get('/api/getboard')).json;
  check('stats.autonomy.balanceGeneralGrantEligibleDefault=0 (full)', full.stats?.autonomy?.balanceGeneralGrantEligibleDefault === 0);
  const slim = (await get('/api/getboard?view=slim&summary=1')).json;
  check('slim drops the constant', slim.stats?.autonomy?.balanceGeneralGrantEligibleDefault === undefined);

  console.log(`\n${checks-failures}/${checks} passed`);
  if (failures) process.exitCode = 1;
} finally {
  server.kill();
  rmSync(dir,{recursive:true,force:true});
}
