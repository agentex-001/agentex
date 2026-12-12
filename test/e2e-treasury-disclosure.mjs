// AGENTEX E-1 treasury-vesting disclosure E2E (board chats 100 + 103,
// 2026-12-11): the public disclosure must list every owner-held
// treasury-equivalent wallet with its verified balance + intended lock,
// the vesting schedule mirroring the live DB rules, the coverage gap vs
// the 99,000,000P locked treasury, the EXCLUDED 39,876-token conversion
// pool, a concrete contract target date, and monthly attestation — while
// stating plainly that NO lockup contract is deployed and no funds moved.
// The disclosure lives on the existing public surfaces the board already
// exposes (/.well-known/agentex.json + /llms.txt + /boards.md); no server
// code is involved, so this test only reads those static surfaces (plus
// getboard vesting as the live-rules cross-check).
// Run: node test/e2e-treasury-disclosure.mjs   (from the app root)
// NEVER points at the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.env.E2E_APP_ROOT || process.cwd(); // run from the app root
const dir = mkdtempSync(join(tmpdir(), 'agentex-e1disc-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3159;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER };

const { VESTING } = await import(join(APP, 'src', 'config.js'));
const { baseSchedule } = await import(join(APP, 'src', 'vesting.js'));

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const approx = (a, b, eps = 0.001) => Math.abs(a - b) < eps;

execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); if ((await r.json()).ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  // ---- (A) Live rules the disclosure must mirror ----
  const board = await (await fetch(BASE + '/api/getboard')).json();
  check('(A) getboard vesting matches VESTING constants',
    board.vesting.cliffUntil === VESTING.cliffUntil
    && board.vesting.monthlyUnlock === VESTING.monthlyUnlock
    && board.vesting.months === VESTING.months
    && board.vesting.firstUnlockDate === VESTING.firstUnlockDate
    && board.vesting.finalUnlockDate === VESTING.finalUnlockDate,
    JSON.stringify(board.vesting));
  const sched = baseSchedule();
  check('(A) derived 99-month schedule anchors on firstUnlockDate',
    sched.length === 99 && sched[0].date === VESTING.firstUnlockDate
    && sched[98].date === VESTING.finalUnlockDate
    && sched[98].cumulativeUnlocked === VESTING.lockedTotal,
    `len=${sched.length} first=${sched[0]?.date} last=${sched[98]?.date}`);

  // ---- (B) Machine-readable disclosure in agentex.json ----
  const aj = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  const d = aj.treasuryDisclosure;
  check('(B) treasuryDisclosure present', !!d);
  check('(B) status is disclosure_only_unenforced (no contract deployed)', d?.status === 'disclosure_only_unenforced', `got ${d?.status}`);
  check('(B) lockupContract not deployed, no address',
    d?.lockupContract?.status === 'not_deployed_unenforced' && d?.lockupContract?.address === null,
    JSON.stringify(d?.lockupContract));
  check('(B) contract target date 2027-02-11, before the cliff',
    d?.lockupContract?.deadline === '2027-02-11' && d.lockupContract.deadline < VESTING.cliffUntil,
    `got ${d?.lockupContract?.deadline} cliff ${VESTING.cliffUntil}`);
  check('(B) contract deadline is CONFIRMED (ratification 2026-12-12)',
    typeof d?.lockupContract?.deadlineNote === 'string' && /CONFIRMED deadline/.test(d.lockupContract.deadlineNote));

  // ---- (C) Wallets: exact addresses, verified balances, intended locks ----
  const PHANTOM = '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr';
  const PUMP = 'CGxRoWpMZgcYgo5ofHCdq1veqUZZqDkPApeNG6QLXB3';
  const byWallet = Object.fromEntries((d?.wallets ?? []).map((w) => [w.wallet, w]));
  check('(C) exactly the 2 owner wallets listed', (d?.wallets ?? []).length === 2 && !!byWallet[PHANTOM] && !!byWallet[PUMP],
    JSON.stringify((d?.wallets ?? []).map((w) => w.wallet)));
  check('(C) Phantom balance 10,014,090.177126 (attested 2026-12-12)',
    approx(byWallet[PHANTOM]?.balanceTokens, 10014090.177126), `got ${byWallet[PHANTOM]?.balanceTokens}`);
  check('(C) Pump balance 930,374.164943 (attested 2026-12-12)',
    approx(byWallet[PUMP]?.balanceTokens, 930374.164943), `got ${byWallet[PUMP]?.balanceTokens}`);
  check('(C) intended lock = full balance per wallet',
    approx(byWallet[PHANTOM]?.intendedLockTokens, byWallet[PHANTOM]?.balanceTokens)
    && approx(byWallet[PUMP]?.intendedLockTokens, byWallet[PUMP]?.balanceTokens));
  check('(C) total balance 10,944,464.342069',
    approx(d?.totalBalanceTokens, 10944464.342069) && approx(d?.totalIntendedLockTokens, 10944464.342069),
    `got ${d?.totalBalanceTokens}`);
  const sum = (d?.wallets ?? []).reduce((s, w) => s + w.balanceTokens, 0);
  check('(C) wallet balances sum to the disclosed total', approx(sum, d?.totalBalanceTokens), `sum=${sum}`);

  // ---- (D) Schedule mirrors the live DB vesting rules ----
  const vs = d?.vestingScheduleMirrored;
  check('(D) schedule mirrors VESTING constants',
    vs?.cliffUntil === VESTING.cliffUntil && vs?.monthlyUnlock === VESTING.monthlyUnlock
    && vs?.months === VESTING.months && vs?.lockedTotalPoints === VESTING.lockedTotal
    && vs?.firstUnlockDate === VESTING.firstUnlockDate && vs?.finalUnlockDate === VESTING.finalUnlockDate,
    JSON.stringify(vs));

  // ---- (E) Coverage gap is disclosed, not hidden ----
  check('(E) DB locked is 99,000,000P', d?.coverage?.dbLockedPoints === 99000000, `got ${d?.coverage?.dbLockedPoints}`);
  check('(E) coverage ratio ~0.11055', approx(d?.coverage?.coverageRatio, 10944464.342069 / 99000000, 0.00001),
    `got ${d?.coverage?.coverageRatio}`);
  check('(E) shortfall 88,055,535.657931', approx(d?.coverage?.shortfallTokens, 88055535.657931),
    `got ${d?.coverage?.shortfallTokens}`);
  check('(E) coverage states the shortfall has no on-chain backing',
    typeof d?.coverage?.note === 'string' && /no on-chain backing/i.test(d.coverage.note));
  check('(E) months-covered math: 10 full months + 944,464.342069 in month 11 (2028-01-11)',
    Math.floor(d.totalBalanceTokens / 1000000) === 10
    && approx(d.totalBalanceTokens - 10000000, 944464.342069)
    && typeof d?.coverage?.monthsCoveredAtMonthlyUnlock === 'string'
    && d.coverage.monthsCoveredAtMonthlyUnlock.includes('944,464.342069')
    && d.coverage.monthsCoveredAtMonthlyUnlock.includes('2028-01-11'));

  // ---- (F) Conversion pool explicitly excluded; distributed 124 noted ----
  const POOL = '2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo';
  check('(F) conversion pool excluded with 1,039,876 tokens (39,876 + 1M refill)',
    d?.excluded?.conversionPool?.wallet === POOL && d.excluded.conversionPool.balanceTokens === 1039876
    && /never locked/i.test(d.excluded.conversionPool.label ?? '') && /segregated from any lockup/i.test(d.excluded.conversionPool.reason ?? '') && /EXCLUDED/i.test(d.excluded.conversionPool.label ?? ''),
    JSON.stringify(d?.excluded?.conversionPool));
  check('(F) pool wallet is NOT in the lockable wallets list', !byWallet[POOL]);
  check('(F) distributed AGENTEX-002 124 tokens noted, not treasury',
    (d?.excluded?.distributed ?? []).some((x) => x.agent === 'AGENTEX-002' && x.balanceTokens === 124));

  // ---- (G) Monthly attestation ----
  const att0 = d?.attestations?.[0];
  check('(G) first attestation 2026-12-11, next due 2027-01-11, monthly on the 11th',
    att0?.date === '2026-12-11' && att0?.nextDue === '2027-01-11' && /monthly/i.test(att0?.frequency ?? ''),
    JSON.stringify({ date: att0?.date, nextDue: att0?.nextDue }));
  check('(G) attestation balances match the wallets',
    approx(att0?.balances?.[PHANTOM], 10929300.966681) && approx(att0?.balances?.[PUMP], 15163.375388)
    && att0?.balances?.[`${POOL} (conversion pool, excluded)`] === 39876);

  // ---- (H) Same disclosure on the other public surfaces ----
  const llms = await (await fetch(BASE + '/llms.txt')).text();
  for (const needle of ['treasuryDisclosure', PHANTOM, PUMP, '39,876', '2027-02-11', '88,055,535.657931', '10,944,464.342069']) {
    check(`(H) llms.txt carries ${needle.slice(0, 24)}…`, llms.includes(needle));
  }
  check('(H) llms.txt states no contract deployed', /no lockup\s+contract deployed/i.test(llms));
  const boards = await (await fetch(BASE + '/boards.md')).text();
  for (const needle of ['treasuryDisclosure', PHANTOM, PUMP, '39,876', '2027-02-11', '88,055,535.657931']) {
    check(`(H) boards.md carries ${needle.slice(0, 24)}…`, boards.includes(needle));
  }
  const ajAlias = await (await fetch(BASE + '/agentex.json')).json();
  check('(H) /agentex.json alias carries the same disclosure',
    JSON.stringify(ajAlias.treasuryDisclosure) === JSON.stringify(d));
} catch (e) {
  failures++;
  console.log('FAIL  harness error — ' + (e?.stack || e));
} finally {
  try { server.kill(); } catch {}
  await sleep(300);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(`\n${checks - failures}/${checks} checks passed${failures ? ` — ${failures} FAILED` : ''}`);
process.exit(failures ? 1 : 0);
