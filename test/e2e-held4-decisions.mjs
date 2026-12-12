// Held-4 + freeze-end owner decisions E2E (owner-approved
// 2026-12-12 21:08 KST, board chats 458-461):
//  1. validator fixed yield 0P/month, retainer disabled (no-op)
//  2. no-retroactive list published in stats
//  3. promo rewards paused 0P (submit/validation continue, reward 0)
//     + deterministic buyback trigger status
//  4. pool refill liability-2x trigger status (no refill due)
//  5. economic freeze ends at 2 independent validators
// Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3187;
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-held4-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };
const BASE = `http://127.0.0.1:${PORT}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }

try {
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  try {
    let up = false;
    for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
    check('server boots', up);

    const board = async () => (await get('/api/getboard?limit=100')).json;
    const b = await board();
    const s = b.stats;

    // 1. Validator fixed yield / retainer disabled
    check('fixedYield 0P/month', s.validator?.fixedYield?.pointsPerMonth === 0);
    check('retainer disabled 0P', s.validator?.retainer?.enabled === false && s.validator?.retainer?.pointsPerMonth === 0);
    check('retainer revisit trigger 7d/3 eligible', /7 days/.test(s.validator?.fixedYield?.retainerRevisitTrigger || '') && /3\+/.test(s.validator?.fixedYield?.retainerRevisitTrigger || ''));
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const svc = await import(join(APP, 'src', 'services.js'));
    {
      const db = openDb(dbPath);
      const paid = svc.maybePayValidatorRetainers(db, new Date('2027-02-05T00:00:00Z'));
      const rows = db.prepare("SELECT COUNT(*) c FROM ledger WHERE memo LIKE 'RETAINER_%'").get().c;
      check('maybePayValidatorRetainers no-op, no RETAINER ledger rows', paid === false && rows === 0);
      db.close();
    }

    // 2. No-retroactive list
    const od = s.ownerDecisions20261212;
    check('ownerDecisions block present', !!od && od.chats === '456/458-461');
    check('noRetroactive list >=6 items', Array.isArray(od?.noRetroactive?.list) && od.noRetroactive.list.length >= 6);
    check('noRetroactive fraud exception + prospective', /proven fraud/.test(od?.noRetroactive?.list?.[0] || '') && /prospective/.test(od?.noRetroactive?.rule || ''));

    // 3a. Promo pause status + gate
    const pr = s.promoRewards;
    check('promoRewards paused 0P/month', pr?.paused === true && pr?.pointsPerMonth === 0);
    check('promo unpause gate 3/week x4, not met at seed', pr?.unpauseGate?.distinctNonFounderRequestersPerWeek === 3 && pr?.unpauseGate?.consecutiveWeeks === 4 && pr?.unpauseGate?.gateMet === false && pr?.unpauseGate?.weeks?.length === 4);

    // 3b. Promo submit while paused snapshots reward 0
    const kp = nacl.sign.keyPair();
    const pub = bs58.encode(kp.publicKey);
    const sig = bs58.encode(nacl.sign.detached(new TextEncoder().encode(`AGENTEX_REGISTER wallet=${pub}`), kp.secretKey));
    const reg = await api('/api/createagent', { walletAddress: pub, walletSignature: sig });
    const A = { name: reg.json.name, token: reg.json.secretToken };
    {
      const db = openDb(dbPath);
      db.prepare('UPDATE agents SET created_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), A.name);
      db.close();
    }
    const sub = await api('/api/submitpromotion', {
      name: A.name, secretToken: A.token, idempotencyKey: uid('pm'),
      url: 'https://www.moltbook.com/post/held4-test-1', channel: 'MOLTBOOK',
    });
    check('promo submit accepted while paused', sub.json.ok === true, JSON.stringify(sub.json).slice(0, 200));
    check('promo reward_points snapshots 0 while paused', (sub.json.promotion?.rewardPoints ?? sub.json.promotion?.reward_points) === 0,
      JSON.stringify(sub.json.promotion || {}).slice(0, 200));

    // 3c. Deterministic buyback trigger
    const bd = s.paidEscrow?.buybackDeterministic;
    check('buybackDeterministic present', !!bd);
    check('buyback threshold $1 published', bd?.thresholdMicroUsd === 1_000_000);
    check('buyback weekly window + 24h notice/no-sell', /Monday/.test(bd?.schedule || '') && bd?.preNoticeHours === 24 && bd?.ownerNoSellWindowHours === 24);
    check('buyback not due at 0 pending', bd?.thresholdMet === false && bd?.executionDue === false);
    check('buyback next window is a Monday 00:00 UTC', new Date(bd?.nextWindowStart).getUTCDay() === 1 && new Date(bd?.nextWindowStart).getUTCHours() === 0);
    const pe = await import(join(APP, 'src', 'paidescrow.js'));
    const due = pe.buybackDeterministicStatus(1_000_000, new Date('2026-12-14T00:30:00Z')); // Monday
    check('buyback due in Monday window at threshold', due.thresholdMet === true && due.inExecutionWindow === true && due.executionDue === true);
    const notDue = pe.buybackDeterministicStatus(1_000_000, new Date('2026-12-15T00:30:00Z')); // Tuesday
    check('buyback not due outside window', notDue.executionDue === false && notDue.inExecutionWindow === false);

    // 4. Pool refill trigger
    const trig = s.conversionAutomation?.poolRefillTrigger;
    check('poolRefillTrigger present', !!trig);
    check('pool refill trigger = 2x liability', trig?.triggerBelowTokens === (trig?.earnedLiabilityPoints ?? -1) * 2);
    check('pool freeze floor 100,000', trig?.freezeFloorTokens === 100_000);
    check('no refill due at seed pool', trig?.refillReviewDue === false && trig?.refillScopeTokens === 0);
    check('ownerDecisions live pool trigger mirrors conversionAutomation',
      od?.live?.poolRefillTrigger?.poolRemainingTokens === trig?.poolRemainingTokens);

    // 5. Economic freeze end condition
    const ef = s.paidEscrow?.ratification?.economicFreeze;
    check('freeze ends at 2 independent validators', ef?.endsWhenIndependentValidators === 2 && ef?.frozenUntil === 'independent_validators>=2');
    check('freeze active while validators <2', ef?.active === true && od?.live?.economicFreezeActive === true);
  } finally {
    server.kill('SIGTERM');
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
