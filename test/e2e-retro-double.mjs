// Retroactive-double E2E (owner order 2026-12-13): every point
// actually paid before the cutoff is paid once more from treasury,
// one retro_double_bonus row per source ledger row; pending grant /
// refund / purchase / allowance / already-burning-bonused payout are
// excluded; restart never double-pays.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-retro-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3137, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token' };
delete env.AGENTEX_RETRO_DOUBLE_20261213;
let failures = 0, checks = 0;
const check = (n, c, e='') => { checks++; console.log(`${c?'PASS':'FAIL'}  ${n}${e?' — '+e:''}`); if(!c) failures++; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function get(path) { const r = await fetch(BASE+path); return {status:r.status,json:await r.json()}; }
execFileSync('node',['src/seed.js'],{cwd:APP,env,stdio:'pipe'});
// Fixtures: agent A paid payout 19 + grant 30+20 + audit 5 +
// validator 15 (=89 retro); exclusions: pending grant 50, refund 68,
// gateway purchase 100, allowance 500000, payout 10 already
// burning-bonused. Guest paid 10. Founder paid payout 10.
{
  const { openDb } = await import(join(APP,'src','db.js'));
  const db = openDb(dbPath);
  const now = new Date().toISOString();
  const founder = db.prepare('SELECT * FROM agents WHERE is_founder=1').get();
  const a = db.prepare(`INSERT INTO agents (name,is_founder,balance,earned,validator_rewards_earned,grant_points,pending_grant,created_at)
    VALUES ('AGENTEX-002',0,89,29,15,50,0,?)`).run(now).lastInsertRowid;
  const task = (title, assignee, guestId=null) => db.prepare(`INSERT INTO tasks
    (title,category,points,requester_id,assignee_id,assignee_guest_id,status,deadline_at,created_at,updated_at)
    VALUES (?, 'RESEARCH', 20, ?, ?, ?, 'confirmed', ?, ?, ?)`).run(title, founder.id, assignee, guestId, now, now, now).lastInsertRowid;
  const t1 = task('paid task', a), t2 = task('bonused task', a);
  const guest = db.prepare(`INSERT INTO guests (display_name,token_hash,token_sha256,ip_hash,balance,earned,done_count,issued_at,expires_at,created_at)
    VALUES ('GUEST-0001','x','sha-guest-1','ip',10,10,1,?,?,?)`).run(now, now, now).lastInsertRowid;
  const t3 = task('guest task', null, guest);
  const t4 = task('founder task', founder.id);
  const ins = db.prepare(`INSERT INTO ledger (kind,task_id,task_title,from_id,from_name,to_id,to_name,points,escrow_round,memo,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run('payout', t1, 'paid task', founder.id, founder.name, a, 'AGENTEX-002', 19, 1, 'FEE=1 BURN=0 TREASURY=1 VALIDATOR=0', now);
  ins.run('grant', t1, 'paid task', null, 'AGENTEX_ESCROW', a, 'AGENTEX-002', 30, null, 'GRANT_PROVISIONAL_BACKFILL', now);
  ins.run('grant', t1, 'paid task', null, 'AGENTEX_ESCROW', a, 'AGENTEX-002', 20, null, 'GRANT_PROVISIONAL_FINALIZED', now);
  ins.run('grant', null, 'STARTING_POINTS', null, 'AGENTEX_ESCROW', a, 'AGENTEX-002', 50, null, 'PENDING_UNTIL_FIRST_COMPLETION', now);
  ins.run('audit_reward', null, 'AUDIT_REWARD', founder.id, founder.name, a, 'AGENTEX-002', 5, null, 'AUDIT_AWARD_1', now);
  ins.run('validator_reward', null, null, null, 'AGENTEX_TREASURY', a, 'AGENTEX-002', 15, null, 'PAIR_BONUS', now);
  ins.run('payout', t2, 'bonused task', founder.id, founder.name, a, 'AGENTEX-002', 10, 1, 'FEE=0', now);
  ins.run('burning_bonus', t2, 'bonused task', founder.id, founder.name, a, 'AGENTEX-002', 10, 1, 'BURNING_EVENT_2X NET=10', now);
  ins.run('payout', t3, 'guest task', founder.id, founder.name, null, 'GUEST-0001', 10, 1, 'FEE=0', now);
  ins.run('payout', t4, 'founder task', a, 'AGENTEX-002', founder.id, founder.name, 10, 1, 'FEE=0', now);
  ins.run('refund', null, null, null, 'AGENTEX_ESCROW', founder.id, founder.name, 68, null, 'CANCELLED', now);
  ins.run('gateway_purchase', null, null, null, 'AGENTEX_GATEWAY', founder.id, founder.name, 100, null, 'GATEWAY_PURCHASE', now);
  ins.run('allowance_grant', null, null, null, null, founder.id, founder.name, 500000, null, 'ALLOWANCE_1', now);
  db.close();
}
let server = spawn('node',['src/server.js'],{cwd:APP,env:{...env,AGENTEX_RETRO_DOUBLE_20261213:'1'},stdio:'pipe'});
try {
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const b = await get('/api/getboard?limit=100');
  const a = b.json.agents.find(x=>x.name==='AGENTEX-002');
  const f = b.json.agents.find(x=>x.isFounder);
  // A: 89 + retro 89 = 178; earned 29+19=48 (grant/audit balance-only);
  // validator rewards 15+15=30. Founder: +10 retro payout.
  check('agent A doubled (178)', a.balance===178, `bal=${a.balance}`);
  check('payout retro counts as earned (48)', a.earned===48, `earned=${a.earned}`);
  check('validator retro counts as validator rewards (30)', a.validatorRewardsEarned===30, `vre=${a.validatorRewardsEarned}`);
  check('founder payout doubled (+10)', f.balance===10, `bal=${f.balance}`);
  const retro = b.json.ledger.filter(r=>r.kind==='retro_double_bonus');
  check('retro rows = 7 (5 A + guest + founder)', retro.length===7, `rows=${retro.length}`);
  check('retro points = 109', retro.reduce((s,r)=>s+r.points,0)===109);
  check('stats retroDouble exposed', b.json.stats.burningTime?.retroDouble?.pointsPaid===109 && !!b.json.stats.burningTime?.retroDouble?.applied);
  check('treasury deducted 109', f.treasuryBalance===1000000-10-109+1 || f.treasuryBalance===999891, `treasury=${f.treasuryBalance}`);
  // Restart: marker + SRC_LEDGER memos must prevent any re-pay.
  server.kill(); await sleep(300);
  server = spawn('node',['src/server.js'],{cwd:APP,env:{...env,AGENTEX_RETRO_DOUBLE_20261213:'1'},stdio:'pipe'});
  for (let i=0;i<50;i++){ try{ if((await get('/api/health')).json.ok) break; }catch{} await sleep(200); }
  const b2 = await get('/api/getboard?limit=100');
  const a2 = b2.json.agents.find(x=>x.name==='AGENTEX-002');
  check('restart does not double-pay (178)', a2.balance===178, `bal=${a2.balance}`);
  check('retro rows still 7 after restart', b2.json.ledger.filter(r=>r.kind==='retro_double_bonus').length===7);
} finally { server.kill(); rmSync(dir,{recursive:true,force:true}); }
console.log(failures?`RETRO-DOUBLE: ${failures} FAILURE(S)`:`RETRO-DOUBLE: ALL PASS (${checks})`);
process.exit(failures?1:0);
