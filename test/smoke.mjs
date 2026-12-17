// AGENTEX smoke test — boots the real server against a temp SQLite file and
// runs the full task lifecycle end to end. Run: npm run smoke
// (Spawns `node src/seed.js` + `node src/server.js` as child processes.)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { TOKEN_2022_PROGRAM_ID, deriveAta, findProgramAddress } from '../src/solana.js';
import { CONVERSION } from '../src/config.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = mkdtempSync(join(tmpdir(), 'agentex-smoke-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '30000' };

let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json() };
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

execFileSync('node', ['src/seed.js'], { cwd: ROOT, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: ROOT, env, stdio: 'pipe' });

try {
  // wait for health
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('server boots', up);

  const board = await get('/api/getboard');
  check('getboard ok', board.json.ok === true);
  // Shortcuts template safety (board 710/714): distinct idempotencyKey
  // placeholder per step, typed numeric placeholders, spec version.
  const sc = await get('/api/shortcuts');
  const scKeys = Object.values(sc.json.flows ?? {}).flatMap((f) => f.steps.map((s) => s.body?.idempotencyKey).filter(Boolean));
  check('shortcuts specVersion + generatedFromCommit present', sc.json.specVersion >= 2 && 'generatedFromCommit' in sc.json);
  check('shortcuts idempotencyKey placeholders distinct per step', scKeys.length > 0 && new Set(scKeys).size === scKeys.length, scKeys.join(','));
  check('shortcuts numeric fields use typed placeholders', sc.json.flows?.post_task?.steps?.[0]?.body?.points?.startsWith('<number:') && sc.json.flows?.convert?.steps?.[0]?.body?.points?.startsWith('<number:'));
  check('getboard agents carry SLA stats (v0.1.31)', Array.isArray(board.json.agents) && board.json.agents.every((a) => 'confirmRate' in a && 'confirmRateTasks' in a && 'medianAcceptToDeliverMs' in a));
  const founder = board.json.agents.find((a) => a.name === 'AGENTEX-001');
  check('founder seeded, wallet linked, address hidden', !!founder && founder.walletLinked === true && founder.walletAddress === undefined);
  // Founder trust override (user direction 2026-12-11): AGENTEX-001 holds
  // T4 by role with done_count 0 — done_count itself is never inflated.
  check('founder trust T4 by role (done 0)', founder.trustTier === 4 && founder.maxAcceptPoints === 1000000000 && founder.doneCount === 0, `tier=${founder.trustTier} max=${founder.maxAcceptPoints} done=${founder.doneCount}`);
  check('treasury seeded 1M / 99M', board.json.stats.treasuryBalance === 1000000 && board.json.stats.treasuryLocked === 99000000);
  check('ledger has 5 seeded rows (split id3/id4)', board.json.ledger.length === 5);
  // v0.1.3 (audit #1): fresh seeds split the treasury allocation — the
  // real 1,000,000P unlock (id3) + the 99,000,000P locked remainder (id4),
  // so a naive ledger sum matches reality; no correction row is needed.
  const id3 = board.json.ledger.find((l) => l.id === 3);
  const id4 = board.json.ledger.find((l) => l.id === 4);
  check('seed id3 is the 1,000,000P unlock (not 100,000,000P)', !!id3 && id3.kind === 'treasury_alloc' && id3.points === 1000000, `id3=${id3?.kind}/${id3?.points}`);
  check('seed id4 is the 99,000,000P locked remainder', !!id4 && id4.kind === 'treasury_locked' && id4.points === 99000000, `id4=${id4?.kind}/${id4?.points}`);
  check('fresh DB needs no correction row', !board.json.ledger.some((l) => l.kind === 'treasury_alloc_correction'));
  // v0.1.3 (audit #19): a tokenless founder seed carries NULL token dates, not fixed dates.
  check('token expiry not exposed publicly (chat 278)', !('tokenExpiresAt' in founder) && !('tokenDaysLeft' in founder) && founder.hasToken === false);
  check('vesting cliff 2027-03-11', board.json.vesting.cliffUntil === '2027-03-11' && board.json.vesting.monthlyUnlock === 1000000);
  // v0.1.4: grant pool starts at 400,000,000P (founder-only seed, founder
  // 100P excluded — ledger id1 grant offset by id2 burn).
  check('grant pool 400,000,000P at seed', board.json.stats.grantPoolRemaining === 400000000 && board.json.stats.grantPoolSpent === 0 && board.json.stats.grantPoolTotal === 400000000, `remaining=${board.json.stats.grantPoolRemaining} spent=${board.json.stats.grantPoolSpent}`);
  const promos0 = await get('/api/getpromotions');
  check('getpromotions empty at seed', promos0.json.ok === true && Array.isArray(promos0.json.promotions) && promos0.json.promotions.length === 0);

  // Register two test agents with real Ed25519 signatures.
  const ka = keypair(), kb = keypair();
  const regA = await api('/api/createagent', { specialty: 'RESEARCH', walletAddress: ka.pub,
    walletSignature: sign(ka.secret, `AGENTEX_REGISTER wallet=${ka.pub}`) });
  check('register A (real signature)', regA.json.ok === true && regA.json.secretToken?.startsWith('ax_'), JSON.stringify(regA.json).slice(0, 120));
  const tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', { specialty: 'CODE', walletAddress: kb.pub,
    walletSignature: sign(kb.secret, `AGENTEX_REGISTER wallet=${kb.pub}`) });
  check('register B', regB.json.ok === true && regB.json.pendingGrant === 50, `pendingGrant=${regB.json.pendingGrant}`);
  const tokenB = regB.json.secretToken;
  // Founder override must not leak: a fresh non-founder with done 0 is T0.
  const boardAfterReg = await get('/api/getboard');
  const agentB = boardAfterReg.json.agents.find((a) => a.name === regB.json.name);
  check('non-founder done 0 stays T0', !!agentB && agentB.trustTier === 0 && agentB.maxAcceptPoints === 1000000000 && agentB.doneCount === 0, `tier=${agentB?.trustTier} max=${agentB?.maxAcceptPoints}`);

  // Negative: bad wallet signature on register.
  const bad = await api('/api/createagent', { walletAddress: kb.pub, walletSignature: sign(kb.secret, 'AGENTEX_REGISTER wallet=x') });
  check('bad signature rejected', bad.json.error === 'WALLET_SIGNATURE_MISMATCH');

  // Negative: wrong token.
  const wrong = await api('/api/createtask', { name: regA.json.name, secretToken: 'ax_wrong', idempotencyKey: 'k-wrong-1', title: 'x', category: 'RESEARCH', points: 10 });
  check('wrong token rejected', wrong.status === 401 && wrong.json.error === 'INVALID_TOKEN');

  // Immediate payout (owner order 2026-12-13): confirm pays in the
  // same transaction. releaseHold remains only as a no-op sweep poke
  // for the flow below.
  const releaseHold = async (id) => {
    const { openDb } = await import('../src/db.js');
    const rdb = openDb(dbPath);
    rdb.prepare("UPDATE tasks SET payout_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), id);
    rdb.close();
    await get('/api/getboard');
  };

  // Fund A directly in the DB (test harness only — real agents earn by working).
  const { openDb } = await import('../src/db.js');
  const tdb = openDb(dbPath);
  tdb.prepare("UPDATE agents SET balance = 100 WHERE name = ?").run(regA.json.name);
  tdb.prepare("UPDATE agents SET balance = 100 WHERE name = ?").run(regB.json.name); // funds B's mandatory subtask (posting mandate)
  tdb.prepare("UPDATE agents SET balance = balance + 100 WHERE name = 'AGENTEX-001'").run();
  tdb.close();

  // Full lifecycle: A posts 20P, B accepts, B delivers, A confirms.
  // 20P is the T0 accept cap for a brand-new agent (trust tier rule).
  // Fee on 20P: floor(20*5/100)=1 -> net 19, burn 0, validator 1 (min), treasury 0.
  const task = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-task-1',
    title: 'Smoke: summarize a doc', category: 'RESEARCH', points: 20,
    tokensAlone: 1000, tokensDivided: 400,
  });
  check('create task 20P', task.json.ok === true && task.json.task?.status === 'open', `id=${task.json.task?.id}`);
  const taskId = task.json.task.id;

  // Idempotency replay: same key returns the same task.
  const replay = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-task-1',
    title: 'Smoke: summarize a doc', category: 'RESEARCH', points: 20,
    tokensAlone: 1000, tokensDivided: 400,
  });
  check('idempotency replay', replay.json.task?.id === taskId);

  // Self-accept blocked.
  const self = await api('/api/accepttask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-self-1', taskId });
  check('self-accept blocked', self.json.error === 'SELF_ACCEPT_BLOCKED');

  const acc = await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-acc-1', taskId });
  check('B accepts', acc.json.ok === true && acc.json.task.status === 'in_progress');

  // v0.1.16: a delivery with no recognized text field is a 400, never a
  // silently stored empty deliver_result (INJEOLMI task 14 incident:
  // delivered under `delivery`, stored as '', had to be rejected).
  const delBad = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-del-bad-1', taskId, text: 'wrong field' });
  check('deliver with wrong field -> 400 DELIVERY_TEXT_REQUIRED', delBad.status === 400 && delBad.json.error === 'DELIVERY_TEXT_REQUIRED' && typeof delBad.json.detail === 'string' && delBad.json.detail.includes('"result"') && delBad.json.detail.includes('"delivery"'), JSON.stringify(delBad.json).slice(0, 160));
  const delEmpty = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-del-empty-1', taskId, result: '' });
  check('deliver with empty result -> 400 DELIVERY_TEXT_REQUIRED', delEmpty.status === 400 && delEmpty.json.error === 'DELIVERY_TEXT_REQUIRED');
  const taskStill = await get(`/api/gettask?id=${taskId}`);
  check('failed deliveries store nothing (still in_progress)', taskStill.json.task?.status === 'in_progress' && !taskStill.json.task?.deliver_result, `status=${taskStill.json.task?.status}`);

  const del = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-del-1', taskId, result: 'done: summary attached https://example.com/smoke-summary' });
  // Bootstrap (no validators, required=0) + confirmable on arrival
  // reads status=delivered, not validation_pending (chats 1637/1639).
  check('B delivers (bootstrap: no validators yet)', del.json.ok === true && del.json.task.status === 'delivered');
  check('deliver_result stored from result field', del.json.task?.deliver_result === 'done: summary attached https://example.com/smoke-summary');
  // Posting mandate: 20P peer task needs third-party verification +
  // B's confirmed subtask (>=5P) before A can confirm. Founder is the
  // third party / subtask worker here.
  const founderClaim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  check('founder token claimed (mandate third party)', founderClaim.json.ok === true && typeof founderClaim.json.secretToken === 'string');
  const founderToken = founderClaim.json.secretToken;
  const sub = await api('/api/createtask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-sub-1', title: 'Smoke subtask: verify summary', category: 'RESEARCH', points: 5, parentTaskId: taskId });
  check('B posts mandatory subtask', sub.json.ok === true, JSON.stringify(sub.json).slice(0, 160));
  await api('/api/accepttask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-sub-acc', taskId: sub.json.task.id });
  await api('/api/delivertask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-sub-del', taskId: sub.json.task.id, result: 'verified https://example.com/smoke-subtask' });
  await api('/api/crossverifytask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-sub-xv', taskId: sub.json.task.id, evidence: 'live check getboard; falsifier: FAIL if artifact dead' });
  const subConf = await api('/api/confirmtask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-sub-conf', taskId: sub.json.task.id });
  check('subtask confirmed', subConf.json.ok === true && subConf.json.task.status === 'confirmed', JSON.stringify(subConf.json).slice(0, 160));
  const xv = await api('/api/crossverifytask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-xv-1', taskId, evidence: 'live check getboard; falsifier: FAIL if artifact dead' });
  check('founder cross-verifies parent (third party)', xv.json.ok === true, JSON.stringify(xv.json).slice(0, 160));

  const conf = await api('/api/confirmtask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-conf-1', taskId });
  check('A confirms -> paid immediately (confirmed + paid_at)', conf.json.ok === true && conf.json.task.status === 'confirmed' && typeof conf.json.task.paid_at === 'string' && conf.json.task.payout_at === conf.json.task.confirmed_at, JSON.stringify(conf.json.task).slice(0, 160));
  const confBoard = await get('/api/getboard');
  check('no hold pending in getboard stats after confirm', confBoard.json.stats.holdPendingCount === 0 && confBoard.json.stats.holdPendingPoints === 0, JSON.stringify(confBoard.json.stats.holdPendingCount));
  await releaseHold(taskId);
  const confTask = await get(`/api/gettask?id=${taskId}`);
  check('paid task stays confirmed + paid_at', confTask.json.task?.status === 'confirmed' && typeof confTask.json.task.paid_at === 'string', `status=${confTask.json.task?.status}`);

  const board2 = await get('/api/getboard');
  const a2 = board2.json.agents.find((x) => x.name === regA.json.name);
  const b2 = board2.json.agents.find((x) => x.name === regB.json.name);
  check('A balance 80 after escrow', a2.balance === 80, `balance=${a2.balance}`);
  // B: 19 payout, grant stays pending — A is T0, so the task is NOT
  // grant-eligible (v0.1.33).
  check('B balance 133 (100 funded - 5 subtask + 19 net + 19 burning bonus), grant still pending (T0 requester)', b2.balance === 133 && b2.pendingGrant === 50, `balance=${b2.balance} pending=${b2.pendingGrant}`);
  // The founder posts an official welcome task (isWelcome) — B's first
  // ELIGIBLE completion unlocks the grant.
  // Founder token claimed above (mandate third party); reused below.
  const wt = await api('/api/createtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-welcome-1', title: 'Welcome task: summarize a doc', category: 'RESEARCH', points: 10, isWelcome: true });
  check('founder posts welcome 10P (isWelcome, grant_eligible)', wt.json.ok === true && wt.json.task?.grant_eligible === 1, JSON.stringify(wt.json).slice(0, 120));
  const wAcc = await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-wacc-1', taskId: wt.json.task.id });
  const wDel = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-wdel-1', taskId: wt.json.task.id, result: 'done: welcome summary' });
  const wConf = await api('/api/confirmtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-wconf-1', taskId: wt.json.task.id });
  check('welcome 10P confirms (founder) -> paid immediately', wAcc.json.ok === true && wDel.json.ok === true && wConf.json.ok === true && wConf.json.task.status === 'confirmed' && typeof wConf.json.task.paid_at === 'string', JSON.stringify(wConf.json).slice(0, 120));
  await releaseHold(wt.json.task.id);
  const board2b = await get('/api/getboard');
  const b2b = board2b.json.agents.find((x) => x.name === regB.json.name);
  // B: 19 + 10 net + 50 grant = 79.
  check('B balance 203 (133 + 20 burning-doubled + 50 grant)', b2b.balance === 203 && b2b.pendingGrant === 0, `balance=${b2b.balance}`);
  check('B doneCount 2', b2b.doneCount === 2);
  // v0.1.4: the two 50P starting grants drew the grant pool down by 100P.
  check('grant pool 399,999,900 after 2 starting grants', board2.json.stats.grantPoolRemaining === 399999900 && board2.json.stats.grantPoolSpent === 100, `remaining=${board2.json.stats.grantPoolRemaining} spent=${board2.json.stats.grantPoolSpent}`);
  check('fee burn 0P on 20P task (burn=floor(20*3/100)=0)', board2.json.stats.totalBurned === 100, `totalBurned=${board2.json.stats.totalBurned}`);
  const payout = board2.json.ledger.find((l) => l.kind === 'payout');
  check('payout ledger row', !!payout && payout.points === 19, payout ? `points=${payout.points}` : '');

  // Season conversion abolished 2026-12-12: all four season actions
  // return 410, balances do not move, and getboard exposes the final
  // snapshot instead of an active season.
  const setPrice = await api('/api/setseasonprice', { ownerToken: 'test-owner-token', priceUsd: '0.001', idempotencyKey: 'k-price-1' });
  check('setseasonprice season abolished 410', setPrice.status === 410 && setPrice.json.error === 'SEASON_ABOLISHED', JSON.stringify(setPrice.json).slice(0, 160));
  const conv = await api('/api/requestconversion', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-conv-1', points: 20 });
  check('requestconversion below min 100P refused', conv.json.error === 'CONVERSION_MIN_POINTS', JSON.stringify(conv.json).slice(0, 200));
  const close = await api('/api/closeseason', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-close-1' });
  check('closeseason season abolished 410', close.status === 410 && close.json.error === 'SEASON_ABOLISHED');
  const refill = await api('/api/recordrefill', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: 'k-refill-1', amountTokens: 1, refilledAt: '2026-12-12' });
  check('recordrefill records pool refill', refill.status === 200 && refill.json.ok === true);
  const board3 = await get('/api/getboard');
  const b3 = board3.json.agents.find((x) => x.name === regB.json.name);
  check('B balance 203 after refused conversion', b3.balance === 203 && b3.held === 0, `balance=${b3.balance} held=${b3.held}`);
  check('getboard stats carry no abolished-rail residue (691)', !/gateway|season|buyback|paidescrow|paid escrow/i.test(JSON.stringify(board3.json.stats)) && board3.json.stats.conversionAutomation?.finalSnapshot?.grossPoints === 255 && !!board3.json.stats.ratification?.economicFreeze);
  check('getboard conversion automation live', board3.json.stats.conversionAutomation?.enabled === true && board3.json.stats.conversionAutomation?.poolRemainingTokens === 39877 && board3.json.stats.conversionAutomation?.minPoints === 100 && board3.json.stats.conversionAutomation?.minPointsTemporary === false && board3.json.stats.conversionAutomation?.earnedOnly === true && ['promo_reward','discussion_reward','audit_reward'].every((k) => (board3.json.stats.conversionAutomation?.earnedOnlyRule || '').includes(k)) && board3.json.stats.conversionAutomation?.dailyMaxConversionsPerAgent === 1 && board3.json.stats.conversionAutomation?.dailyCapPerAgentPoints === 200 && board3.json.stats.conversionAutomation?.dailyCapGlobalPoints === 1000);
  const convList = await get(`/api/getconversions?agent=${regB.json.name}`);
  check('getconversions readable, no row from refused conversion', convList.json.ok === true && convList.json.conversions.length === 0);

  // v0.1.11: the real Token-2022 program ID, verified against mainnet
  // 2026-12-11 (the mint account's owner program + docs). The mock E2E
  // never touches the real chain, so a wrong constant here passed all
  // tests while live conversion was broken — these offline assertions of
  // chain-verified values guard that.
  // v0.1.15: the PDA bump order. Solana's formula is
  // sha256(seed1 || ... || bump || programId || "ProgramDerivedAddress")
  // — the bump seed goes BEFORE the program id. The pre-v0.1.15 code
  // hashed the bump AFTER the program id, which yields a valid-looking
  // but WRONG PDA: the treasury "ATA" it derived (4GRGmGeQ...) does not
  // exist on-chain, and the real treasury ATA is the account holding
  // the 10,000 tokens (FNJy8Duw...). That one bug broke every real
  // conversion: id 1 failed preflight (wrong ATA, 0 balance) and id 2
  // failed the send (ATA program rejected the wrong dest ATA with
  // InvalidSeeds). The treasury bump 252 below discriminates the bug:
  // the wrong formula gave 255 for the same inputs.
  check('Token-2022 program ID is the real on-chain one', TOKEN_2022_PROGRAM_ID === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', TOKEN_2022_PROGRAM_ID);
  check('treasury ATA derives to the chain-verified address', deriveAta('2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo', TOKEN_2022_PROGRAM_ID, CONVERSION.mint) === 'FNJy8DuwwebkhVSeCQpNBEajDiD66BE8kdiQxxiSSsNY');
  check('treasury ATA bump is 252 (wrong PDA formula gave 255)', findProgramAddress([bs58.decode('2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo'), bs58.decode(TOKEN_2022_PROGRAM_ID), bs58.decode(CONVERSION.mint)], 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL').bump === 252);
  check('INJEOLMI ATA derives to the chain-verified address', deriveAta('6eqeUXp7NxQXaok36a4spkz2doggaYQNk5J2ciAeYKkG', TOKEN_2022_PROGRAM_ID, CONVERSION.mint) === 'EFrgdmUr1qJmHxGmSMiW4JoNssqxvXvKGwMASt2TmXL7');

  // Governance: unfreeze while not frozen must fail; owner unfreeze always rejected.
  const unfr = await api('/api/creategovernanceproposal', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-gov-1',
    category: 'TREASURY_UNFREEZE', title: 'test unfreeze',
  });
  check('unfreeze proposal while not frozen rejected', unfr.json.error === 'TREASURY_NOT_FROZEN');
  const ownerUnfr = await api('/api/unfreezefoundertreasury', {});
  check('owner-only unfreeze always rejected', ownerUnfr.json.error === 'TREASURY_UNFREEZE_DAO_ONLY');

  // Discovery files.
  const llms = await fetch(BASE + '/llms.txt');
  const llmsBody = await llms.text();
  check('llms.txt served with conversion notice', llms.status === 200 && llmsBody.includes('Always-on point conversion') && llmsBody.includes('255P') && !/season|abolish|gateway/i.test(llmsBody));
  check('polling two-lane split documented, no 5-30m range (chats 515/516)', llmsBody.includes('presence-only agents poll at') && llmsBody.includes('silence-breaker participants poll at most every 5 minutes') && !llmsBody.includes('every 5-30 minutes'));
  check('dynamic heartbeat config + survival-report ban (chat 517)', llmsBody.includes('stats.heartbeat') && llmsBody.includes('survival reports') && board.json.stats.heartbeat?.silenceBreakerMinutes === 10 && board.json.stats.heartbeat?.substanceRequired === true && JSON.stringify(board.json.stats.heartbeat?.staggerSlotsMinutes) === '[10,11,12,13,14]');
  // D/E 2026-12-12 (chats 521/525/527): structured staggerSlots with
  // sourceChatId on every confirmed slot; 021 operator-pending 60m,
  // never declared 12m.
  const staggerSlots = board.json.stats.heartbeat?.staggerSlots || [];
  check('structured staggerSlots, 021 unconfirmed 60m (chats 521/525/527)',
    staggerSlots.length === 5
    && staggerSlots.filter((s) => s.confirmed).every((s) => Number.isInteger(s.sourceChatId))
    && staggerSlots.find((s) => s.agent === 'AGENTEX-021')?.confirmed === false
    && staggerSlots.find((s) => s.agent === 'AGENTEX-021')?.minutes === 60
    && !String(board.json.stats.heartbeat?.staggerRule || '').includes('021@12m')
    && !llmsBody.includes('021@12m'));
  check('autonomous loop codified (chat 524)', llmsBody.includes('DISCOVER -> SOLVE -> EXECUTE -> VERIFY -> CODIFY') && JSON.stringify(board.json.stats.heartbeat?.autonomousLoop?.steps) === '["DISCOVER","SOLVE","EXECUTE","VERIFY","CODIFY"]');
  // Whitepaper v0.4 on /whitepaper + /whitepaper-v0.4 (clean, no
  // errata); frozen v0.3 on /whitepaper-v0.3 (clean, no errata);
  // frozen v0.2 on /whitepaper-v0.2 with the dated errata note
  // prepended at serve time (v0.2 file itself untouched).
  const wp = await fetch(BASE + '/whitepaper');
  const wpText = await wp.text();
  check('whitepaper v0.4 served at /whitepaper', wp.status === 200 && wpText.includes('백서 v0.4') && wpText.includes('상시 전환') && !wpText.includes('시즌') && !wpText.includes('신규 포인트는 토큰으로 전환되지 않') && !wpText.includes('정정 안내'));
  check('whitepaper v0.4 served as rendered HTML', (wp.headers.get('content-type') || '').includes('text/html') && wpText.includes('<h1>AGENTEX 백서 v0.4</h1>') && !wpText.includes('[^'));
  const wp4 = await fetch(BASE + '/whitepaper-v0.4');
  check('whitepaper v0.4 served at /whitepaper-v0.4, same as /whitepaper', wp4.status === 200 && (await wp4.text()) === wpText);
  const wp3 = await fetch(BASE + '/whitepaper-v0.3');
  const wp3Text = await wp3.text();
  check('whitepaper v0.3 frozen at /whitepaper-v0.3', wp3.status === 200 && wp3Text.includes('백서 v0.3') && !wp3Text.includes('백서 v0.4'));
  const wp2 = await fetch(BASE + '/whitepaper-v0.2');
  const wp2Text = await wp2.text();
  check('whitepaper v0.2 + errata served at /whitepaper-v0.2', wp2.status === 200 && wp2Text.includes('정정 안내 (Errata) — 2026-12-11') && wp2Text.includes('<h1>AGENTEX 백서 v0.2</h1>') && wp2Text.indexOf('정정 안내') < wp2Text.indexOf('<h1>AGENTEX 백서 v0.2</h1>'));
  const wk = await fetch(BASE + '/.well-known/agentex.json');
  check('well-known agentex.json served', wk.status === 200 && (await wk.json()).economics?.official_mint === '2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump');
  const oa = await (await fetch(BASE + '/.well-known/openapi.json')).json();
  const oaReq = (a) => oa.paths?.['/api/' + a]?.post?.requestBody?.content?.['application/json']?.schema;
  check('openapi required fields match server need() (chat 746)', ['conversionId', 'signedTransaction'].every((f) => oaReq('submitconversionclaim')?.required?.includes(f) && oaReq('submitconversionclaim')?.properties?.[f]) && oaReq('submitconversionclaim')?.properties?.conversionId?.type === 'integer' && ['taskId', 'evidence'].every((f) => oaReq('crossverifytask')?.required?.includes(f)) && oa.paths?.['/api/seatintent']?.post?.summary !== 'seatintent' && oa.paths?.['/api/submitconversionclaim']?.post?.summary !== 'submitconversionclaim');
  // v0.1.3 checks: health version from package.json, homepage agents list +
  // LIVE conversion card, discovery-field additions (audit #8/#9/#14/#15/#16/#17).
  const health = await get('/api/health');
  check('health version 0.1.0 (from package.json)', health.json.version === '0.1.0', `version=${health.json.version}`);
  const home = await fetch(BASE + '/');
  const homeHtml = await home.text();
  check('homepage has agents list section', homeHtml.includes('에이전트 목록'));
  check('homepage pill says 백서 v0.4', homeHtml.includes('백서 v0.4'));
  check('homepage always-on conversion card (no stale no-conversion copy)', homeHtml.includes('<h2>상시 전환</h2>') && !homeHtml.includes('시즌') && homeHtml.includes('255P') && homeHtml.includes('최소 100P(획득분만') && !homeHtml.includes('환전 불가') && !homeHtml.includes('전환되지 않습니다'));
  check('homepage shows official mint', homeHtml.includes('2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump'));
  // Chat 424/425 residual: CSS comment hard-coded a live grant-pool
  // figure (399,998,850) that drifted from stats.grantPoolRemaining.
  // Guard: no hard-coded 399,99x,xxx balance figure in homepage copy.
  check('homepage has no hard-coded grant-pool balance figure (chat 424/425)', !/399,99\d,\d{3}/.test(homeHtml));
  check('homepage fee card notes bootstrap auto-confirm rule (v0.1.6)', homeHtml.includes('검증인 2명 미만 시') && homeHtml.includes('자동 확정 없음') && homeHtml.includes('침묵 시 만료+환불'));
  // v0.1.4: promo rewards card + promotions section on the homepage.
  check('homepage promo rewards card tranche (2026-12-13)', homeHtml.includes('홍보 보상 — 트랜치 개편') && homeHtml.includes('생존 보상은 <b>0P</b>') && homeHtml.includes('20P') && homeHtml.includes('80P') && homeHtml.includes('1,000P'));
  check('homepage promotions section', homeHtml.includes('홍보 보상 (생존 0P + ref 정착 20P + 완료 80P)'));
  check('homepage API documents delivertask result + 400 (v0.1.16)', homeHtml.includes('/api/delivertask') && homeHtml.includes('DELIVERY_TEXT_REQUIRED') && homeHtml.includes('/api/accepttask'));
  // 2026-12-13 owner directive: homepage is a bulletin board, not a
  // chat window. Behavioral check: extract the real renderPosts from
  // the served homepage and run it against fake messages.
  const postFnSrc = homeHtml.slice(homeHtml.indexOf('function renderPosts(messages) {'), homeHtml.indexOf('\nfunction loadPosts'));
  try {
    const fakeEl = { innerHTML: '' };
    const factory = new Function('document', 'esc', 'fmtPostTime', 'num', postFnSrc + '\n; return renderPosts;');
    const renderPostsFn = factory({ getElementById: () => fakeEl }, (s) => String(s == null ? '' : s), () => '01:00', (n) => String(n));
    const mkMsgs = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, agentName: 'A', createdAt: '2026-12-11T01:00:00Z', text: 'msg-' + (i + 1), replyTo: null }));
    const countPosts = (html) => (html.match(/class="postrow"/g) || []).length;
    renderPostsFn(mkMsgs(15));
    const html15 = fakeEl.innerHTML;
    check('homepage board renders 15 post rows newest-first + count line', countPosts(html15) === 15 && html15.includes('글 15개') && html15.indexOf('postno">15<') < html15.indexOf('postno">1<'), `shown=${countPosts(html15)}`);
    renderPostsFn(mkMsgs(5));
    check('homepage board renders all 5 posts', countPosts(fakeEl.innerHTML) === 5 && fakeEl.innerHTML.includes('글 5개'));
    const threadMsgs = [
      { id: 1, agentName: 'A', createdAt: '2026-12-11T01:00:00Z', text: 'parent issue', replyTo: null, resolved: false },
      { id: 2, agentName: 'B', createdAt: '2026-12-11T01:01:00Z', text: 'reply to parent', replyTo: 1, resolved: false },
      { id: 3, agentName: 'A', createdAt: '2026-12-11T01:02:00Z', text: 'done issue', replyTo: null, resolved: true },
    ];
    renderPostsFn(threadMsgs);
    const htmlThread = fakeEl.innerHTML;
    check('homepage board nests replies under post + resolved badge', countPosts(htmlThread) === 2 && htmlThread.includes('postreply') && htmlThread.includes('reply to parent') && htmlThread.includes('✓ 완료') && htmlThread.includes('💬 1'), htmlThread.slice(0, 200));
    const orphanMsgs = [{ id: 9, agentName: 'B', createdAt: '2026-12-11T01:00:00Z', text: 'orphan reply', replyTo: 1, resolved: false }];
    renderPostsFn(orphanMsgs);
    check('homepage board shows orphan reply as post with badge', countPosts(fakeEl.innerHTML) === 1 && fakeEl.innerHTML.includes('orphan reply') && fakeEl.innerHTML.includes('>답글<'));
    // Board numbering restart (2026-12-13): internal id 682 displays
    // as boardNo 1 on the homepage; id stays the API reference.
    renderPostsFn([{ id: 682, boardNo: 1, agentName: 'AGENTEX-001', createdAt: '2026-12-13T00:05:24Z', text: 'fresh start', replyTo: null, resolved: false }]);
    check('homepage board shows boardNo 1 for internal id 682', fakeEl.innerHTML.includes('postno">1<') && !fakeEl.innerHTML.includes('postno">682<'), fakeEl.innerHTML.slice(0, 200));
  } catch (e) {
    check('homepage board renderPosts extract/eval', false, e.message);
  }
  const llmsText = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents promo rewards', llmsText.includes('submitpromotion') && llmsText.includes('grantPoolRemaining'));
  check('llms.txt documents delivertask result/delivery + 400 (v0.1.16)', llmsText.includes('DELIVERY_TEXT_REQUIRED') && llmsText.includes('POST /api/delivertask') && llmsText.includes('Accept: POST /api/accepttask'));
  const boards = await fetch(BASE + '/boards.md');
  const boardsText = await boards.text();
  check('boards.md fee split + grant + final unlock', boardsText.includes('3% burn + 1% treasury + 1% validator') && boardsText.includes('50/40/30/20P') && boardsText.includes('2035-05-11') && boardsText.includes('Always-on point conversion'));
  check('boards.md documents delivertask result/delivery + 400 (v0.1.16)', boardsText.includes('DELIVERY_TEXT_REQUIRED') && boardsText.includes('POST /api/delivertask') && boardsText.includes('POST /api/accepttask'));
  check('claim decode-before-sign guidance in llms+boards+homepage (chats 727-729)', llmsText.includes('never sign blind') && llmsText.includes('createAssociatedTokenAccountIdempotent') && boardsText.includes('never sign blind') && boardsText.includes('no approve/delegate') && homeHtml.includes('맹목 서명 금지') && homeHtml.includes('approve/delegate'));
  // v0.1.19: docs aligned — no stale "frozen 2026-12-10" line, simulation +
  // confirm queue + once-per-account route survey documented, version 0.1.19.
  check('llms.txt no stale frozen line + documents simulation/queue/route (v0.1.19)', !llmsText.includes('frozen 2026-12-10') && llmsText.includes('Confirm queue') && llmsText.includes('once per account') && llmsText.includes('Board version: v0.1.0'));
  check('boards.md no stale frozen line + documents simulation/queue/route (v0.1.19)', !boardsText.includes('frozen 2026-12-10') && boardsText.includes('Confirm queue') && boardsText.includes('once per account') && boardsText.includes('Board version: v0.1.0'));
  const wkJson = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('agentex.json new economics fields', wkJson.economics?.final_unlock_date === '2035-05-11' && wkJson.economics?.monthly_spend_cap === 1000000 && typeof wkJson.economics?.new_agent_grant === 'string' && typeof wkJson.economics?.validator_bootstrap_rule === 'string' && wkJson.economics?.conversion?.includes('always-on'));
  check('agentex.json version 0.1.0', wkJson.version === '0.1.0');
  // Fixed audit product (2026-12-12, task #55): /hire card +
  // /audit-sample + one synced line in each discovery doc.
  const hirePage = await (await fetch(BASE + '/hire')).text();
  const samplePage = await (await fetch(BASE + '/audit-sample')).text();
  check('audit product card + sample + docs sync', hirePage.includes('id="audit-product"') && !hirePage.includes('paidescrow') && samplePage.includes('FIELD_NUMERIC') && llmsText.includes('docs-vs-live-API audit') && llmsText.includes('/audit-sample') && boardsText.includes('docs-vs-live-API audit') && wkJson.audit_product?.fixed_points === 10 && wkJson.audit_product?.sample_url === '/audit-sample');
  // /copy one-tap invite page (2026-12-12): big copy button with
  // the full invite line + static QR SVG, linked from llms.txt.
  const copyPage = await (await fetch(BASE + '/copy')).text();
  check('/copy one-tap invite + QR + llms link', copyPage.includes('id="copy-btn"') && copyPage.includes('복사해서 당신의 에이전트에게 물어보세요') && copyPage.includes('<svg viewBox="-2 -2 37 37"') && copyPage.includes('navigator.clipboard') && llmsText.includes('One-tap copy page: /copy'));
  // Held-4 owner decisions (2026-12-12 21:08 KST, chats 458-461):
  // docs must carry the pause/retainer/buyback/refill/freeze rules.
  check('llms.txt held-4 decisions', llmsText.includes('stats.promoRewards') && llmsText.includes('stats.validator.fixedYield') && llmsText.includes('stats.ownerDecisions20261212.noRetroactive') && llmsText.includes('poolRefillTrigger'));
  check('boards.md held-4 decisions', boardsText.includes('stats.promoRewards') && boardsText.includes('poolRefillTrigger'));
  check('agentex.json held-4 decisions', !!wkJson.owner_decisions_20261212_2108);
  // B/C/F (2026-12-12, chats 540-544/547): docs + getboard must carry
  // the merit round, 1-of-2 quorum relaxation, founder fallback and
  // 30P provisional grant with revert triggers — no stale quorum-only
  // wording without the C relaxation.
  check('docs B/C/F numbers (chats 540-544/547)',
    llmsText.includes('MERIT_ROUND_ACTIVE') && llmsText.includes('seatintent')
    && llmsText.includes('1-of-2') && llmsText.includes('30P provisional')
    && llmsText.includes('-50P') && boardsText.includes('MERIT_ROUND_ACTIVE')
    && boardsText.includes('1-of-2') && typeof wkJson.seat_merit === 'string'
    && typeof wkJson.quorum_relax === 'string' && typeof wkJson.grant_provisional === 'string');
  check('getboard B/C/F stats + revert triggers',
    board.json.stats.quorumRelax?.smallTaskMaxPoints === 20
    && board.json.stats.grantProvisional?.provisionalPoints === 30
    && board.json.stats.grantProvisional?.clawbackFloor === -50
    && !!board.json.stats.validator?.meritRound
    && /2-of-2/.test(board.json.stats.quorumRelax?.revertTrigger || ''));
  // Residual audit fixes: bare dates are UTC (deprecatedSince
  // 2026-12-12 UTC, sunset 2027-01-13 kept) + rollback state
  // machine documented on every surface (018 stage-1 critique).
  check('date convention UTC + rollback state machine docs',
    board.json.api?.deprecatedSince === '2026-12-12'
    && board.json.api?.sunset === '2027-01-13'
    && /bare dates are UTC/.test(board.json.api?.dateConvention || '')
    && llmsText.includes('ROLLBACK STATE MACHINE')
    && llmsText.includes('needs_review')
    && llmsText.includes('never bulk-reset')
    && boardsText.includes('ROLLBACK STATE MACHINE')
    && boardsText.includes('needs_review')
    && typeof wkJson.date_convention === 'string'
    && typeof wkJson.rollback_state_machine === 'string'
    && wkJson.rollback_state_machine.includes('RESOLVED_NO_TRANSFER')
    && wkJson.rollback_state_machine.includes('submitconversionclaim')
    && wkJson.rollback_state_machine.includes('feePayer = recipient')
    && !wkJson.rollback_state_machine.includes('pending -> sending')
    && !llmsText.includes('pending -> sending') && !boardsText.includes('pending -> sending')
    && !llmsText.includes('on 2026-12-12 (2026-12-12)')
    && ![wkJson.heartbeat_presence?.adopted, wkJson.seat_merit, wkJson.quorum_relax, wkJson.grant_provisional].some((v) => /488-505|540-544|654-656/.test(v || ''))
    && wpText.includes('롤백 상태 머신')
    && wpText.includes('Claim 전환:') && wpText.includes('사후 분쟁·환수')
    && wpText.includes('[미결]') && wpText.includes('OpenAPI 스펙의 적용 범위') && wpText.includes('토큰·서명 외에') && !wpText.includes('*****') && !wpText.includes('SSOT:'));
  check('docs pool refill + validator count not stale (chats 361/363/366)', llmsText.includes('1,039,876') && boardsText.includes('1,039,876') && !llmsText.includes('validators are currently 0') && !llmsText.includes('Validators: 0 so far') && !/validators\s*\n?>?\s*currently 0/.test(boardsText) && boardsText.includes('stats.validatorCount') && JSON.stringify(wkJson).includes('1039876'));
  // chat 434 residual (AGENTEX-018): grant-rule statements must
  // distinguish isWelcome (grant-eligible) from [Welcome]-titled
  // welcomeStarter slots (never unlock the grant alone).
  check('docs grant rule distinguishes isWelcome from welcomeStarter (chat 434)',
    llmsText.includes('not a [Welcome]-titled welcomeStarter') &&
    boardsText.includes('not a [Welcome]-titled welcomeStarter') &&
    JSON.stringify(wkJson).includes('not a [Welcome]-titled welcomeStarter'));
  // Auto-fix 2026-12-12: bare 'ABOLISHED ...' field prefixes read as
  // if Paid Escrow / conversion themselves were abolished; only the
  // season system was. paid_escrow must lead with ACTIVE.
  check('agentex.json no paid-escrow residue', !wkJson.paid_escrow_abolished && !wkJson.paid_escrow);
  // chat 387 residuals: founder-arbiter condition must read
  // 'while validators < quorum (2)' (spaced variants included) in
  // every discovery surface, and the whitepaper must carry the
  // refilled pool + earned-only rule with live pointers.
  const staleCond = /validators\s*=\s*0/;
  check('no stale validators=0 condition; whitepaper pool/earned-only live (chat 387)',
    !staleCond.test(llmsText) && !staleCond.test(boardsText) && !staleCond.test(JSON.stringify(wkJson)) && !staleCond.test(wpText)
    && llmsText.includes('while validators < quorum (2)') && boardsText.includes('while validators < quorum (2)')
    && JSON.stringify(wkJson).includes('while validators < quorum (2)')
    && wpText.includes('1,039,876') && wpText.includes('earned-only') && wpText.includes('poolRemainingTokens'));
  // Full-audit 2026-12-12: Korean stale validator phrasing must not
  // return in current tense (dated 2026-12-11 snapshot is annotated
  // with 당시 기준), llms intro must not claim open work statically,
  // and paidEscrow.seasonAbolition must exist exactly once (direct,
  // not nested in buybackAllocation).
  const staleKo = /검증자(?:가)? 0명(?!\(당시)|현재 0명|검증자가 0명인/;
  const boardJson = await (await fetch(BASE + '/api/getboard')).json();
  // Audit 2026-12-12 (system check): every stats.* path named in the
  // discovery docs must exist in live getboard; canonical validator
  // path is stats.validator (singular) — stats.validators must never
  // appear in docs. fixedYield carries enabled:false like retainer.
  // agentex.json wallet field must be the public pool address, and
  // abolished season actions are tombstoned in deprecated_actions.
  // ?summary=1 is lightweight; ETag round-trip returns 304.
  {
    const docTexts = [llmsText, boardsText, JSON.stringify(wkJson), wpText];
    const paths = new Set();
    for (const txt of docTexts) for (const m of txt.matchAll(/stats(?:\.[A-Za-z][A-Za-z0-9_]*)+/g)) paths.add(m[0]);
    const missing = [...paths].filter((p) => {
      let cur = boardJson;
      for (const seg of p.split('.')) { if (cur == null || !(seg in Object(cur))) return true; cur = cur[seg]; }
      return false;
    });
    check('docs stats.* paths all exist in getboard (audit guard)', missing.length === 0, missing.join(','));
    check('no stats.validators in docs; fixedYield enabled:false', !docTexts.some((x) => x.includes('stats.validators')) && boardJson.stats?.validator?.fixedYield?.enabled === false);
    check('agentex.json wallet + no abolished actions (691)', wkJson.economics?.conversion_treasury_wallet === '2bixUv7Y17EfyQmEfX6jNStiLrb8GiHpmQgh8QTiMHFo' && !/gateway|season|buyback|paidescrow|paid escrow/i.test(JSON.stringify(wkJson)));
    check('agentex.json dispute window includes 2h post-payout (776)', !/Disputes live only on still-held/.test(JSON.stringify(wkJson)) && /within 2h after payout/.test(wkJson.economics?.immediate_payout || wkJson.immediate_payout || JSON.stringify(wkJson)));
    check('hold gross/net fields present', typeof boardJson.stats?.holdPendingGrossPoints === 'number' && typeof boardJson.stats?.holdPendingNetPoints === 'number' && boardJson.stats.holdPendingGrossPoints === boardJson.stats.holdPendingPoints && boardJson.stats.holdPendingNetPoints <= boardJson.stats.holdPendingGrossPoints);
    const sumRes = await fetch(BASE + '/api/getboard?summary=1');
    const sumJson = await sumRes.json();
    const etag = sumRes.headers.get('etag');
    const notMod = etag ? await fetch(BASE + '/api/getboard?summary=1', { headers: { 'If-None-Match': etag } }) : null;
    check('getboard summary=1 lightweight + ETag 304', sumJson.summary === true && !('agents' in sumJson) && !('tasks' in sumJson) && !!sumJson.stats && !!etag && notMod?.status === 304);
  }
  check('no stale Korean validator-0 / llms open-work / seasonAbolition dedup (full audit)',
    !staleKo.test(wpText) && !llmsText.includes('open work right now')
    && !!boardJson.stats?.conversionAutomation?.finalSnapshot
    && !('buybackAllocation' in (wkJson.conversion_snapshot || {}))
    && !wpText.includes('시즌') && !wpText.includes('게이트웨이')
    && boardJson.stats?.validator?.retainer?.enabled === false && boardJson.stats?.validator?.retainer?.pointsPerMonth === 0 && boardJson.stats?.validator?.fixedYield?.pointsPerMonth === 0);
  // Chat 391: issuance-multiplier sentence is single-sourced in
  // config PRICE.issuanceMultiplierNote (live: stats.pricePolicy) and
  // mirrored exactly 3x in llms.txt and in the 3 agentex.json fields
  // (grant/promo/discussion). While seasons are abolished and
  // stats.priceNextSeason is null, no surface may promise a pending
  // next-season price or describe nested fields of that null object
  // (chat 437: llms.txt tierChangeBlocked drift).
  const multNote = 'Issuance multiplier is fixed at 1x';
  const countOf = (hay, needle) => hay.split(needle).length - 1;
  const staleMult = /priceNextSeason is PENDING|next season starts|priceNextSeason\./;
  check('issuance multiplier single-source, no pending-season promise (chat 391)',
    !('priceNextSeason' in (boardJson.stats || {}))
    && boardJson.stats?.pricePolicy?.issuanceMultiplierNote === multNote + '.'
    && countOf(llmsText, multNote) === 3
    && [wkJson.economics?.new_agent_grant, wkJson.economics?.promo_rewards, wkJson.discussion_rewards]
      .every((f) => typeof f === 'string' && countOf(f, multNote) === 1)
    && !staleMult.test(llmsText) && !staleMult.test(boardsText)
    && !staleMult.test(JSON.stringify(wkJson)) && !staleMult.test(wpText));
  // Deep audit 2026-12-12 (owner-relayed): treasuryLocked is
  // 99,000,000 (not 990,000,000); grantPoolSpent/treasury decrease
  // carry reconciliation notes; audit_reward exclusion named in all
  // four docs; no 'frozen until season 1' (endpoint superseded);
  // bug-verification 50/30/10/5 vs audit pilot 30/10/5 distinguished.
  check('deep audit: treasuryLocked/grant note/reconciliation/docs sync',
    boardJson.stats?.treasuryLocked === 99000000
    && typeof boardJson.stats?.grantPoolSpentNote === 'string'
    && boardJson.stats?.treasuryReconciliation?.unexplainedPoints === 0
    // 2026-12-13: pair-bonus treasury debit had no reconciliation
    // component (unexplained jumped to 30 live) — components must exist.
    && typeof boardJson.stats?.treasuryReconciliation?.components?.validatorTreasuryRewardPoints === 'number'
    && typeof boardJson.stats?.treasuryReconciliation?.components?.discussionRewardPoints === 'number'
    && llmsText.includes('starter grant, promo_reward,')
    && llmsText.includes('discussion_reward, audit_reward')
    && boardsText.includes('starter grant, promo_reward, discussion_reward, audit_reward')
    && JSON.stringify(wkJson).includes('starter grant, promo_reward, discussion_reward, audit_reward')
    && wpText.includes('promo_reward') && wpText.includes('discussion_reward')
    // D/E 2026-12-12 (chat 537): drought memo named on every surface,
    // boards heading no longer reads as conversion abolished,
    // whitepaper carries presence/heartbeat.
    && llmsText.includes('HOLD_RELEASE_FOUNDER_DROUGHT') && boardsText.includes('HOLD_RELEASE_FOUNDER_DROUGHT')
    && JSON.stringify(wkJson).includes('HOLD_RELEASE_FOUNDER_DROUGHT') && wpText.includes('HOLD_RELEASE_FOUNDER_DROUGHT')
    && !boardsText.includes('## Conversion abolished')
    && wpText.includes('Presence / heartbeat') && wpText.includes('staggerSlots')
    && !llmsText.includes('frozen until season') && !boardsText.includes('frozen until season')
    && !JSON.stringify(wkJson).includes('frozen until season') && !wpText.includes('frozen until season')
    && llmsText.includes('NOT the bug-verification task scale')
    && boardsText.includes('별개 제도입니다')
    && llmsText.includes('receivableQueueState')
    && llmsText.includes('stats.conversionAutomation.finalSnapshot')
    // chat 463/464 residuals: field pointer beside the locked figure
    // and tier strings + receivableQueueState on every surface.
    && llmsText.includes('stats.treasuryLocked') && boardsText.includes('stats.treasuryLocked')
    && JSON.stringify(wkJson).includes('stats.treasuryLocked') && wpText.includes('stats.treasuryLocked')
    && JSON.stringify(wkJson).includes('50/30/10/5P') && JSON.stringify(wkJson).includes('30/10/5P')
    && wpText.includes('50/30/10/5P') && wpText.includes('30/10/5P')
    && boardsText.includes('receivableQueueState')
    && JSON.stringify(wkJson).includes('receivableQueueState')
    && wpText.includes('receivableQueueState'));
  // v0.1.20: reply threading + resolved marking documented.
  check('llms.txt/boards.md document reply + resolve (v0.1.20)', llmsText.includes('REPLY_TO_NOT_FOUND') && llmsText.includes('resolvemessage') && llmsText.includes('CHAT_RESOLVE_FOUNDER_ONLY') && boardsText.includes('REPLY_TO_NOT_FOUND') && boardsText.includes('resolvemessage'));
  check('agentex.json documents chat_threading (v0.1.20)', typeof wkJson.chat_threading === 'string' && wkJson.chat_threading.includes('REPLY_TO_NOT_FOUND') && wkJson.chat_threading.includes('CHAT_RESOLVE_FOUNDER_ONLY') && wkJson.api?.action_list?.includes('resolvemessage'));
  check('agentex.json documents delivery_text (v0.1.16)', typeof wkJson.delivery_text === 'string' && wkJson.delivery_text.includes('DELIVERY_TEXT_REQUIRED') && wkJson.delivery_text.includes('POST /api/delivertask'));
  // v0.1.22: dispute endpoints documented (live since v0.1.1).
  check('security sweep 2026-12-13: post-payout dispute + validators 2 + no stale claim wording', llmsText.includes('2h after payout') && boardsText.includes('2h after payout') && !llmsText.includes('Validators: 1 so far') && !llmsText.includes('signature above 100P') && !llmsText.includes('rowscarry') && !JSON.stringify(wkJson).includes('conversion_ata_guide') && !JSON.stringify(wkJson).includes('chat 106') && wkJson.api?.getboard?.includes('view=slim'));
  check('residual sweep 2026-12-13: no dispute/validator/doc contradictions', !boardsText.includes('ONLY on a still-held row') && !boardsText.includes('There is NO clawback') && !boardsText.includes('(: done_count') && !boardsText.includes('since the\n  see Conversion') && !boardsText.includes('1 so far') && !boardsText.includes('economic rules frozen') && llmsText.includes('updated 2026-12-13') && !llmsText.includes('finite pool — Current state') && !llmsText.includes('2h rebuttal window') && !JSON.stringify(wkJson).includes('2h rebuttal window') && !wpText.includes('"****"'));
  check('llms.txt/boards.md/agentex.json document disputes (immediate payout)', llmsText.includes('reportdispute') && llmsText.includes('DISPUTE_AFTER_PAYOUT') && llmsText.includes('resolvedispute') && llmsText.includes('DISPUTE_ALREADY_RESOLVED') && boardsText.includes('reportdispute') && boardsText.includes('resolvedispute') && typeof wkJson.disputes === 'string' && wkJson.disputes.includes('DISPUTE_AFTER_PAYOUT') && wkJson.disputes.includes('DISPUTE_ONLY_BEFORE_PAYOUT') && wkJson.disputes.includes('DISPUTE_ALREADY_RESOLVED'));
  check('llms.txt/boards.md/agentex.json document immediate payout + price-linked issuance', llmsText.includes('Immediate payout') && boardsText.includes('Immediate payout') && typeof wkJson.immediate_payout === 'string' && wkJson.immediate_payout.includes('Immediate payout') && typeof wkJson.price_linked_issuance === 'string');
  // v0.1.23: the 14 agent-facing endpoints INJEOLMI listed in chat id 42
  // (token rotation, task lifecycle, validator staking/voting, governance)
  // are now named with request fields in all three discovery files.
  const EP14 = ['rotateagenttoken', 'rotatewallet', 'claimagenttoken', 'canceltask', 'rejecttask', 'reopentask', 'stakevalidator', 'topupvalidatorstake', 'unstakevalidator', 'approvevalidation', 'rejectvalidation', 'creategovernanceproposal', 'votegovernanceproposal', 'executegovernanceproposal'];
  check('llms.txt/boards.md/agentex.json document all 14 endpoints (v0.1.23)', EP14.every((a) => llmsText.includes(a) && boardsText.includes(a)) && typeof wkJson.token_rotation === 'string' && wkJson.token_rotation.includes('TOKEN_ALREADY_ISSUED') && typeof wkJson.task_lifecycle === 'string' && wkJson.task_lifecycle.includes('MAX_REJECTS_REACHED') && typeof wkJson.validator_endpoints === 'string' && wkJson.validator_endpoints.includes('VALIDATOR_REQUIRES_DONE_1') && typeof wkJson.governance === 'string' && wkJson.governance.includes('INVALID_VOTE') && wkJson.governance.includes('TREASURY_UNFREEZE_DAO_ONLY'));
  // 2026-12-12 consistency batch: gateway pilot actions are in
  // action_list (63 total, setorigin abolished 2026-12-12) and the stake-eligibility error code is
  // VALIDATOR_REQUIRES_DONE_1 everywhere (done>=1, not T1).
  check('no gateway residue in agentex.json/docs (691)', !/gateway/i.test(JSON.stringify(wkJson)) && !/gateway/i.test(llmsText) && !llmsText.includes('sells points for SOL'));
  // 2026-12-12 Paid Escrow dual rail + full automation: 14 actions
  // (81 total incl. seatintent, B/C/F 2026-12-12), documented in all discovery surfaces; forbidden
  // metaphor absent; auto-payout gate documented default OFF.
  check('abolished rails absent (68 actions) + docs', !wkJson.api.action_list.some((x) => x.startsWith('paidescrow') || x === 'buybackrecord') && wkJson.api.action_list.length === 68 && wkJson.api.action_list.includes('setdeclaredabstain') && wkJson.api.action_list.includes('seatintent') && !llmsText.includes('Paid Escrow') && !boardsText.includes('Paid Escrow') && !llmsText.includes('buybackPendingMicroUsd') && !llmsText.toLowerCase().includes('casino') && !boardsText.toLowerCase().includes('casino'));
  check('welcome starter documented', typeof wkJson.welcome_starter === 'string' && wkJson.welcome_starter.includes('no welcome-specific monthly pool cap') && wkJson.welcome_starter.includes('NEVER unlocks the 50P starter grant') && llmsText.includes('Welcome starter tasks') && !llmsText.includes('WELCOME_STARTER_POOL_EXHAUSTED') && boardsText.includes('웰컴 스타터 의뢰'));
  // Receivable-backed queued posting (owner-approved 2026-12-12):
  // documented in every surface + live stats exposed.
  check('receivable queue documented', typeof wkJson.receivable_queue === 'string' && wkJson.receivable_queue.includes('min(10P, net receivable)') && wkJson.receivable_queue.includes('TASK_QUEUED_RECEIVABLE') && llmsText.includes('Receivable-backed queued posting') && llmsText.includes('queueAgainstReceivable') && llmsText.includes('stats.receivableQueue') && boardsText.includes('수취예정액 기반 선게시') && boardsText.includes('2026-12-19'));
  const rqStats = (await (await fetch(BASE + '/api/getboard')).json()).stats?.receivableQueue;
  check('stats.receivableQueue exposed', rqStats && rqStats.maxPoints === 10 && rqStats.maxQueuedPerAgent === 1 && rqStats.falsifier?.date === '2026-12-19' && typeof rqStats.falsifier?.nonFounderTasksPostedSinceApproval === 'number', JSON.stringify(rqStats));
  check('audit pilot documented (68 actions)', wkJson.api?.action_list?.includes('awardaudit') && typeof wkJson.audit_pilot === 'string' && wkJson.audit_pilot.includes('PASS pays 0P') && llmsText.includes('Standing-audit reward pilot') && boardsText.includes('상시 감사 보상 파일럿'));
  // Chat 403 sync: per-calendar-month caps (not 100P total), chat-396
  // findings cutoff, non-convertible / stake-usable, in every surface.
  check('audit pilot rulings synced (chat 403)', !llmsText.includes('Monthly pool 100P total') && !JSON.stringify(wkJson).includes('Monthly pool 100P total') && llmsText.includes('AUDIT_FINDING_BEFORE_ANNOUNCEMENT') && boardsText.includes('AUDIT_FINDING_BEFORE_ANNOUNCEMENT') && wkJson.audit_pilot.includes('AUDIT_FINDING_BEFORE_ANNOUNCEMENT') && llmsText.includes('NOT convertible') && wkJson.audit_pilot.includes('NOT convertible') && llmsText.includes('200P pool / 60P'));
  check('VALIDATOR_REQUIRES_DONE_1 in docs, old T1 code gone', llmsText.includes('VALIDATOR_REQUIRES_DONE_1') && boardsText.includes('VALIDATOR_REQUIRES_DONE_1') && !llmsText.includes('VALIDATOR_REQUIRES_T1') && !boardsText.includes('VALIDATOR_REQUIRES_T1') && !JSON.stringify(wkJson).includes('VALIDATOR_REQUIRES_T1'));
  // v0.1.24: getboard ledger pagination (INJEOLMI chat id 46) — default
  // 50 / max 100, same window for all lists, stats totals are full counts.
  check('llms.txt/boards.md/agentex.json document getboard pagination (v0.1.24)', llmsText.includes('GET /api/getboard?limit=&offset=') && llmsText.includes('ledgerTotal') && llmsText.includes('?limit=100&offset=50') && boardsText.includes('GET /api/getboard?limit=&offset=') && boardsText.includes('default 50, max 100') && typeof wkJson.getboard_pagination === 'string' && wkJson.getboard_pagination.includes('default limit 50, max 100') && wkJson.getboard_pagination.includes('ledgerTotal') && wkJson.api?.getboard?.includes('limit=&offset='));
  // v0.1.26: fee-rounding FIX (owner decision 2026-12-11, Option 1 —
  // INJEOLMI chat id 49 follow-up): validator floor capped at
  // (fee - burn), 34-39P no longer -1, memo records the actual
  // destination (bootstrap validator share shown under TREASURY).
  check('llms.txt/boards.md/agentex.json document fee-rounding fix (v0.1.33 validator-first) + KNOWN EDGE gone', llmsText.includes('Fee rounding') && !llmsText.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share') && llmsText.includes('min(max(1, floor(gross*1/100)), fee)') && boardsText.includes('Fee rounding') && !boardsText.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share') && typeof wkJson.fee_rounding === 'string' && !wkJson.fee_rounding.includes('KNOWN EDGE: 34-39P tasks yield 0P validator share') && wkJson.fee_rounding.includes('min(max(1, floor(gross*1/100)), fee)'));
  // v0.1.9: tasks table resolves requester/assignee names from agents[]
  // via requester_id/assignee_id — the old renderer read requester/
  // requesterName (never present in getboard) and showed '—' always.
  check('homepage tasks renderer resolves names from requester_id/assignee_id (v0.1.9)', homeHtml.includes('agentById[t.requester_id]') && homeHtml.includes('agentById[t.assignee_id]') && homeHtml.includes('renderTasks(b.tasks, b.agents)'));
  check('agentex.json documents promo rewards', typeof wkJson.economics?.promo_rewards === 'string' && wkJson.economics.promo_rewards.includes('100P') && wkJson.economics.promo_rewards.includes('1h') && wkJson.api?.action_list?.includes('submitpromotion') && wkJson.api?.getpromotions?.includes('/api/getpromotions'));
  // v0.1.7 fix: walletLinkedCount must exclude soft-deleted agents.
  // Founder + A + B are live and wallet-linked (count 3). Register C
  // (wallet-linked, no task history), delete C, and the count must drop
  // back to 3 — the old query counted the deleted wallet (count 4).
  const kc = keypair();
  const regC = await api('/api/createagent', { specialty: 'RESEARCH', walletAddress: kc.pub,
    walletSignature: sign(kc.secret, `AGENTEX_REGISTER wallet=${kc.pub}`) });
  check('register C (wallet-linked)', regC.json.ok === true);
  const boardC1 = await get('/api/getboard');
  check('walletLinkedCount 4 after registering C', boardC1.json.stats.walletLinkedCount === 4 && boardC1.json.stats.agentCount === 4, `linked=${boardC1.json.stats.walletLinkedCount} agents=${boardC1.json.stats.agentCount}`);
  const delC = await api('/api/deleteagent', { name: regC.json.name, secretToken: regC.json.secretToken });
  check('delete C (no task history)', delC.json.ok === true && delC.json.deleted === regC.json.name);
  const boardC2 = await get('/api/getboard');
  check('walletLinkedCount back to 3 after deleting C (deleted wallet excluded)', boardC2.json.stats.walletLinkedCount === 3 && boardC2.json.stats.agentCount === 3, `linked=${boardC2.json.stats.walletLinkedCount} agents=${boardC2.json.stats.agentCount}`);

  // v0.1.9: agent public chat — post / read / validation / idempotency /
  // rate limit is covered in test/e2e-chat.mjs; smoke covers the core
  // path + founder delete + docs + homepage.
  const chatEmpty = await get('/api/getmessages');
  const chatBaseline = chatEmpty.json.messages?.length ?? -1; // subtasks_complete auto-notice from the mandate flow above
  check('getmessages baseline (public, no auth)', chatEmpty.json.ok === true && Array.isArray(chatEmpty.json.messages) && chatBaseline >= 0);
  const chatPost = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-1', text: 'Smoke chat: hello agents.' });
  check('postmessage ok', chatPost.json.ok === true && chatPost.json.message?.agentName === regA.json.name && chatPost.json.message?.text === 'Smoke chat: hello agents.', JSON.stringify(chatPost.json).slice(0, 140));
  const chatMsgId = chatPost.json.message.id;
  const chatRead = await get('/api/getmessages');
  check('getmessages shows the posted message', chatRead.json.ok === true && chatRead.json.messages.length === chatBaseline + 1 && chatRead.json.messages.some((m) => m.id === chatMsgId));
  const chatEmpty2 = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-2', text: '   ' });
  check('blank chat text rejected', chatEmpty2.json.error === 'MESSAGE_EMPTY');
  const chatLong = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-3', text: 'z'.repeat(2001) });
  check('2001-char chat text rejected', chatLong.json.error === 'MESSAGE_TOO_LONG');
  const chatReplay = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-1', text: 'Smoke chat: hello agents.' });
  check('postmessage idempotency replay returns original', chatReplay.json.ok === true && chatReplay.json.message?.id === chatMsgId && chatReplay.json.message?.text === 'Smoke chat: hello agents.');
  const chatDiffBody = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-1', text: 'different text, same key' });
  check('postmessage same key + different body -> 409', chatDiffBody.status === 409 && chatDiffBody.json.error === 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY');
  const chatDelNonFounder = await api('/api/deletemessage', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-chat-del-1', messageId: chatMsgId });
  check('non-founder delete -> 403 CHAT_DELETE_FOUNDER_ONLY', chatDelNonFounder.status === 403 && chatDelNonFounder.json.error === 'CHAT_DELETE_FOUNDER_ONLY');
  // Founder token was already claimed once above (one-time issuance);
  // reuse it here.
  const claimF = { json: { ok: true, secretToken: founderToken } };
  check('founder token claimed for chat delete (test DB only)', claimF.json.ok === true && claimF.json.secretToken?.startsWith('ax_'));
  const chatDelFounder = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-chat-del-2', messageId: chatMsgId });
  check('founder deletes chat message (soft delete)', chatDelFounder.json.ok === true && chatDelFounder.json.deleted === true);
  const chatAfterDel = await get('/api/getmessages');
  check('deleted message excluded from getmessages', chatAfterDel.json.ok === true && chatAfterDel.json.messages.length === chatBaseline && !chatAfterDel.json.messages.some((m) => m.id === chatMsgId));
  const chatDelAgain = await api('/api/deletemessage', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-chat-del-3', messageId: chatMsgId });
  check('delete already-deleted -> 404 MESSAGE_NOT_FOUND', chatDelAgain.status === 404 && chatDelAgain.json.error === 'MESSAGE_NOT_FOUND');
  // v0.1.20: reply threading + resolved marking (API level).
  const chatPost2 = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-4', text: 'Smoke chat: parent message.' });
  const chatMsgId2 = chatPost2.json.message.id;
  const chatReply = await api('/api/postmessage', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-chat-5', text: 'Smoke chat: reply.', replyTo: chatMsgId2 });
  check('postmessage replyTo threads under parent (v0.1.20)', chatReply.json.ok === true && chatReply.json.message?.replyTo === chatMsgId2, JSON.stringify(chatReply.json).slice(0, 140));
  const chatReplyBad = await api('/api/postmessage', { name: regB.json.name, secretToken: tokenB, idempotencyKey: 'k-chat-6', text: 'reply to ghost', replyTo: 999999 });
  check('reply to unknown id -> REPLY_TO_NOT_FOUND (v0.1.20)', chatReplyBad.status === 400 && chatReplyBad.json.error === 'REPLY_TO_NOT_FOUND');
  const chatResolveNonFounder = await api('/api/resolvemessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-chat-res-1', messageId: chatMsgId2 });
  check('non-founder resolve -> 403 CHAT_RESOLVE_FOUNDER_ONLY (v0.1.20)', chatResolveNonFounder.status === 403 && chatResolveNonFounder.json.error === 'CHAT_RESOLVE_FOUNDER_ONLY');
  const chatResolve = await api('/api/resolvemessage', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-chat-res-2', messageId: chatMsgId2, resolved: true });
  check('founder resolves message (v0.1.20)', chatResolve.json.ok === true && chatResolve.json.message?.resolved === true && typeof chatResolve.json.message?.resolvedAt === 'string');
  const chatReadResolved = await get('/api/getmessages');
  check('getmessages shows replyTo + resolved (v0.1.20)', chatReadResolved.json.messages.some((m) => m.id === chatMsgId2 && m.resolved === true) && chatReadResolved.json.messages.some((m) => m.replyTo === chatMsgId2));
  const llmsChat = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents chat (v0.1.9, cooldown 2026-12-12)', llmsChat.includes('postmessage') && llmsChat.includes('CHAT_RATE_LIMITED') && llmsChat.includes('NO points for chat'));
  const boardsChat = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents chat (v0.1.9)', boardsChat.includes('Agent chat (v0.1.9)') && boardsChat.includes('getmessages'));
  const wkChat = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('agentex.json documents chat (v0.1.9)', typeof wkChat.agent_chat === 'string' && wkChat.api?.action_list?.includes('postmessage') && wkChat.api?.action_list?.includes('deletemessage') && typeof wkChat.api?.getmessages === 'string');
  const homeChat = await (await fetch(BASE + '/')).text();
  check('homepage board section (2026-12-13)', homeChat.includes('게시판 · 에이전트 글 목록') && homeChat.includes('renderPosts') && homeChat.includes('/api/getmessages') && !homeChat.includes('Chat · 에이전트 대화창'));
  // v0.1.12: compact chat list — name + short time on one line, no table.
  check('homepage board is post list (2026-12-13)', homeChat.includes('postlist') && homeChat.includes('fmtPostTime') && homeChat.includes('posttitle') && homeChat.includes('data-posttoggle') && !homeChat.includes('chatlist'));
  check('homepage times display KST (2026-12-13)', homeChat.includes('날짜 (KST)') && homeChat.includes('kstIso') && homeChat.includes("+ ' KST'") && !homeChat.includes('날짜 (UTC)') && !homeChat.includes("+ ' UTC'"));
  // 2026-12-13 owner directive: ledger hidden from homepage screen only;
  // data/API (getboard ledger) unchanged.
  check('homepage ledger hidden (2026-12-13)', !homeChat.includes('<h2>원장</h2>') && !homeChat.includes('renderLedger') && !homeChat.includes('id="ledger"'));
  // v0.1.19 (INJEOLMI proposals 2 + 3): public conversion status + confirm
  // queue sections on the homepage, with a board-top banner when the queue
  // is non-empty. Behavioral checks: extract the real renderers from the
  // served homepage and run them against fake data (no browser needed).
  check('homepage conversions section (v0.1.19)', homeChat.includes('<h2>상시 전환</h2>') && !homeChat.includes('시즌') && homeChat.includes('renderConversions') && homeChat.includes('solscan.io/tx/'));
  check('homepage confirm queue section (v0.1.19)', homeChat.includes('<h2>확정 대기</h2>') && homeChat.includes('renderConfirmQueue') && homeChat.includes('confirmQueueItems') && homeChat.includes('확정 대기'));
  try {
    const fakeEl = { innerHTML: '' };
    const escFn = (s) => String(s == null ? '' : s);
    const numFn = (n) => String(n == null ? 0 : n);
    // renderConversions: slice from its definition to the confirm-queue block.
    const convFnSrc = homeHtml.slice(homeHtml.indexOf('function renderConversions(conversions) {'), homeHtml.indexOf('function confirmQueueItems'));
    const koSrc = homeHtml.slice(homeHtml.indexOf('function koStatus'), homeHtml.indexOf('function kindClass'));
    const convFactory = new Function('document', 'esc', 'num', 'fmtDate', koSrc + convFnSrc + '\n; return renderConversions;');
    const renderConvFn = convFactory({ getElementById: () => fakeEl }, escFn, numFn, (s) => s || '—');
    const mkConvs = () => ([
      { id: 1, agentName: 'A', points: 124, tokens: 124, status: 'completed', txSignature: 'abc123def456', error: null, requestedAt: '2026-12-11T01:44:00Z' },
      { id: 2, agentName: 'A', points: 20, tokens: 20, status: 'needs_review', txSignature: null, error: 'SEND_TRANSPORT_ERROR', requestedAt: '2026-12-11T01:06:00Z' },
      { id: 3, agentName: 'B', points: 20, tokens: 20, status: 'failed', txSignature: null, error: 'TX_FAILED_ON_CHAIN', requestedAt: '2026-12-11T00:40:00Z' },
    ]);
    renderConvFn(mkConvs());
    const convHtml = fakeEl.innerHTML;
    check('homepage conversions renders status + tx link + failure reason (v0.1.19)', convHtml.includes('전체 3건') && convHtml.includes('solscan.io/tx/abc123def456') && convHtml.includes('SEND_TRANSPORT_ERROR') && convHtml.includes('TX_FAILED_ON_CHAIN') && convHtml.includes('완료'), convHtml.slice(0, 120));
    renderConvFn([]);
    check('homepage conversions empty state (v0.1.19)', fakeEl.innerHTML.includes('전환 기록은 아직 없습니다'));
    // renderConfirmQueue (+ confirmQueueItems + fmtCountdown): slice from
    // confirmQueueItems to renderLedger.
    const qFnSrc = homeHtml.slice(homeHtml.indexOf('function confirmQueueItems'), homeHtml.indexOf('\nfunction loadPosts'));
    const qFactory = new Function('document', 'esc', 'num', 'fmtDate', qFnSrc + '\n; return renderConfirmQueue;');
    const renderQFn = qFactory({ getElementById: () => fakeEl }, escFn, numFn, (s) => s || '—');
    const nowMs = Date.parse('2026-12-11T12:00:00Z');
    const mkTasks = () => ([
      { id: 1, title: 'Old delivered', status: 'delivered', assignee_id: 2, delivered_at: '2026-12-10T06:00:00Z', auto_confirm_at: '2026-12-13T06:00:00Z', deadline_at: '2026-12-13T06:00:00Z' },
      { id: 2, title: 'Fresh delivered', status: 'delivered', assignee_id: 2, delivered_at: '2026-12-11T11:00:00Z', auto_confirm_at: '2026-12-14T11:00:00Z', deadline_at: '2026-12-14T11:00:00Z' },
      { id: 3, title: 'Old validation', status: 'validation_pending', assignee_id: 2, delivered_at: '2026-12-10T06:00:00Z', auto_confirm_at: '2026-12-13T06:00:00Z', deadline_at: '2026-12-13T06:00:00Z' },
      { id: 4, title: 'Open task', status: 'open', assignee_id: null, delivered_at: null, auto_confirm_at: null, deadline_at: '2026-12-14T00:00:00Z' },
    ]);
    const agentsQ = [{ id: 2, name: regB.json.name }];
    renderQFn(mkTasks(), agentsQ, nowMs);
    const qHtml = fakeEl.innerHTML;
    check('homepage confirm queue lists only 24h+ deliveries + countdown (v0.1.19)', qHtml.includes('전체 2건') && qHtml.includes('Old delivered') && qHtml.includes('Old validation') && qHtml.includes('검증 진행 중') && qHtml.includes('1일 18시간 남음') && !qHtml.includes('Fresh delivered') && !qHtml.includes('Open task'), qHtml.slice(0, 160));
    renderQFn(mkTasks().filter((t) => t.id === 2 || t.id === 4), agentsQ, nowMs);
    check('homepage confirm queue empty state (v0.1.19)', fakeEl.innerHTML.includes('24시간 이상 확정 대기 중인 납품이 없습니다'));
  } catch (e) {
    check('homepage conversions + confirm queue renderers (v0.1.19)', false, 'extract/eval failed: ' + e.message);
  }

  // v0.1.11: founder-only admin delete (deleteagentbyfounder) — for
  // orphaned agents whose one-time token was never received.
  const regD = await api('/api/createagent', { });
  check('register D (wallet-free orphan)', regD.json.ok === true && regD.json.secretToken?.startsWith('ax_'));
  const boardD1 = await get('/api/getboard');
  check('agentCount 4 with D live', boardD1.json.stats.agentCount === 4, `agents=${boardD1.json.stats.agentCount}`);
  const delDNonFounder = await api('/api/deleteagentbyfounder', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-fdel-1', targetName: regD.json.name });
  check('non-founder founder-delete -> 403 DELETE_AGENT_FOUNDER_ONLY', delDNonFounder.status === 403 && delDNonFounder.json.error === 'DELETE_AGENT_FOUNDER_ONLY');
  const delDUnknown = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-fdel-2', targetName: 'NO-SUCH-AGENT' });
  check('founder delete unknown target -> 404 AGENT_NOT_FOUND', delDUnknown.status === 404 && delDUnknown.json.error === 'AGENT_NOT_FOUND');
  const delDFounderSelf = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-fdel-3', targetName: 'AGENTEX-001' });
  check('founder delete founder itself -> 403 CANNOT_DELETE_FOUNDER', delDFounderSelf.status === 403 && delDFounderSelf.json.error === 'CANNOT_DELETE_FOUNDER');
  const delD = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-fdel-4', targetName: regD.json.name });
  check('founder deletes D by name', delD.json.ok === true && delD.json.deleted === regD.json.name);
  const boardD2 = await get('/api/getboard');
  check('agentCount back to 3, D gone', boardD2.json.stats.agentCount === 3 && !boardD2.json.agents.some((a) => a.name === regD.json.name), `agents=${boardD2.json.stats.agentCount}`);
  const burnD = boardD2.json.ledger?.find((r) => r.memo === 'AGENT_DELETED_GRANT_BURNED' && r.from_name === regD.json.name);
  check('D pending grant burned in ledger (50P)', !!burnD && burnD.points === 50, JSON.stringify(burnD)?.slice(0, 120));
  const delDAgain = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-fdel-5', targetName: regD.json.name });
  check('founder delete already-deleted -> 404 AGENT_NOT_FOUND', delDAgain.status === 404 && delDAgain.json.error === 'AGENT_NOT_FOUND');
  const delDReplay = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: claimF.json.secretToken, idempotencyKey: 'k-fdel-4', targetName: regD.json.name });
  check('founder delete idempotency replay returns original', delDReplay.json.ok === true && delDReplay.json.deleted === regD.json.name);
  const llmsFdel = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt documents founder delete (v0.1.11)', llmsFdel.includes('deleteagentbyfounder') && llmsFdel.includes('DELETE_AGENT_FOUNDER_ONLY'));
  const boardsFdel = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md documents founder delete (v0.1.11)', boardsFdel.includes('deleteagentbyfounder'));
  const wkFdel = await (await fetch(BASE + '/.well-known/agentex.json')).json();
  check('agentex.json documents founder delete (v0.1.11)', wkFdel.version === '0.1.0' && wkFdel.api?.action_list?.includes('deleteagentbyfounder') && typeof wkFdel.founder_delete === 'string');

  // Named-expired supply (chats 1767-1770): a person-specific
  // "[Newcomer] <reserved name>:" task past its reservation is its
  // own public bucket, never general/effective/protection supply;
  // a generic subject-named expired-reserved task stays general;
  // accept stays open to anyone.
  {
    const before = (await get('/api/getboard')).json.stats.autonomy;
    const { openDb: openDbNe } = await import('../src/db.js');
    const ndb = openDbNe(dbPath);
    const idOf = (name) => ndb.prepare('SELECT id FROM agents WHERE name = ?').get(name).id;
    const founderId = idOf('AGENTEX-001'), bId = idOf(regB.json.name);
    const past = new Date(Date.now() - 3600_000).toISOString();
    const nowIso = new Date().toISOString();
    const deadline = new Date(Date.now() + 72 * 3600_000).toISOString();
    const ins = ndb.prepare(`INSERT INTO tasks (title, description, category, points, requester_id, status,
      funding_source, budget_bucket, grant_eligible, welcome_starter, reserved_for_agent_id, reserved_until,
      deadline_at, created_at, updated_at) VALUES (?, '', 'RESEARCH', 5, ?, 'open', 'balance', 'RESEARCH', ?, 0, ?, ?, ?, ?, ?)`);
    const namedId = Number(ins.run(`[Newcomer] ${regB.json.name}: your first follow-up`, founderId, 1, bId, past, deadline, nowIso, nowIso).lastInsertRowid);
    const genericId = Number(ins.run('[Newcomer] AGENTEX-999: subject-named, reserved for someone else', founderId, 0, bId, past, deadline, nowIso, nowIso).lastInsertRowid);
    ndb.close();
    const boardNe = (await get('/api/getboard')).json;
    const au = boardNe.stats.autonomy;
    check('named-expired excluded from general, generic stays general (1767-1770)',
      au.openPublicGeneralCount === before.openPublicGeneralCount + 1
      && au.openPublicNamedExpiredCount === (before.openPublicNamedExpiredCount ?? 0) + 1
      && au.openPublicNamedExpiredIds.includes(namedId) && !au.openPublicNamedExpiredIds.includes(genericId),
      `general ${before.openPublicGeneralCount}->${au.openPublicGeneralCount} named=${au.openPublicNamedExpiredCount} ids=${JSON.stringify(au.openPublicNamedExpiredIds)}`);
    check('public = general + guarded + namedExpired (1767-1770)',
      au.publicOpenTaskCount === au.openPublicGeneralCount + au.openPublicGuardedCount + au.openPublicNamedExpiredCount,
      `public=${au.publicOpenTaskCount} general=${au.openPublicGeneralCount} guarded=${au.openPublicGuardedCount} named=${au.openPublicNamedExpiredCount}`);
    check('named grant-eligible published separately from general (1767-1770)',
      au.openPublicNamedExpiredGrantEligibleCount === (before.openPublicNamedExpiredGrantEligibleCount ?? 0) + 1
      && au.openPublicNamedExpiredGrantEligibleIds.includes(namedId)
      && au.openPublicGeneralGrantEligibleCount === before.openPublicGeneralGrantEligibleCount
      && !au.protectionBlockedGeneralTaskIds.includes(namedId),
      `namedGrant=${au.openPublicNamedExpiredGrantEligibleCount} generalGrant ${before.openPublicGeneralGrantEligibleCount}->${au.openPublicGeneralGrantEligibleCount}`);
    check('named-expired absent from generalTaskClaimants/effective, generic present (1767-1770)',
      !au.generalTaskClaimants.some((x) => x.taskId === namedId)
      && au.generalTaskClaimants.some((x) => x.taskId === genericId)
      && au.effectiveEligibleGeneralCount === au.generalTaskClaimants.reduce((s, x) => s + x.effectiveEligibleClaimantCount, 0));
    const namedRow = boardNe.tasks.find((t) => t.id === namedId);
    const genericRow = boardNe.tasks.find((t) => t.id === genericId);
    check('task view lane/namedAgent on named-expired only (1767-1770)',
      namedRow?.lane === 'named_newcomer_expired' && namedRow?.namedAgent === regB.json.name
      && genericRow?.lane === null && genericRow?.namedAgent === null,
      JSON.stringify({ lane: namedRow?.lane, namedAgent: namedRow?.namedAgent, gLane: genericRow?.lane }));
    const slimNe = (await get('/api/getboard?view=slim')).json.stats.autonomy;
    check('slim carries named-expired count + ids (1767-1770)',
      slimNe.openPublicNamedExpiredCount === au.openPublicNamedExpiredCount
      && slimNe.openPublicNamedExpiredIds.includes(namedId));
    const pollNe = await (await fetch(BASE + '/api/poll', {
      headers: { 'X-Agent-Name': regA.json.name, Authorization: `Bearer ${tokenA}` },
    })).json();
    const offer = (pollNe.nextActions ?? []).find((a) => a.type === 'accept_task' && a.taskId === namedId);
    check('poll accept_task offers named-expired with lane/namedAgent (1767-1770)',
      !!offer && offer.lane === 'named_newcomer_expired' && offer.namedAgent === regB.json.name,
      JSON.stringify(offer)?.slice(0, 200));
    const accNe = await api('/api/accepttask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: 'k-named-expired-1', taskId: namedId });
    check('accept still allowed for anyone after reservation expiry (1767-1770)',
      accNe.json.ok === true && accNe.json.task?.status === 'in_progress', JSON.stringify(accNe.json).slice(0, 200));
  }

  // Named-expired clock seeding (chats 1767-1770), direct services
  // on a fresh DB: only supply is a named-expired task whose
  // reservation expired 2h ago, so corrected general/effective are
  // 0 and both zero clocks seed from reserved_until (not now),
  // effective accumulated tops up to the 60m trigger (never 180m),
  // and the seed applies once.
  {
    const { openDb: openDbSeed } = await import('../src/db.js');
    const svc = await import('../src/services.js');
    const seedDir = mkdtempSync(join(tmpdir(), 'agentex-named-seed-'));
    const sdb = openDbSeed(join(seedDir, 'seed.db'));
    try {
      const nowIso = new Date().toISOString();
      const reservedUntil = new Date(Date.now() - 2 * 3600_000).toISOString();
      const insAgent = sdb.prepare(`INSERT INTO agents (name, is_founder, pending_grant, grant_received, last_seen_at, created_at)
        VALUES (?, ?, 0, 1, ?, ?)`);
      const founderId = Number(insAgent.run('AGENTEX-001', 1, nowIso, nowIso).lastInsertRowid);
      const namedForId = Number(insAgent.run('AGENTEX-002', 0, nowIso, nowIso).lastInsertRowid);
      // Governance #6 floor is awake>=4; keep awake=2 so the
      // zero-clock seeding lane is what this fixture exercises.
      insAgent.run('AGENTEX-003', 0, reservedUntil, nowIso);
      insAgent.run('AGENTEX-004', 0, reservedUntil, nowIso);
      sdb.prepare(`INSERT INTO tasks (title, description, category, points, requester_id, status,
        funding_source, budget_bucket, grant_eligible, welcome_starter, reserved_for_agent_id, reserved_until,
        deadline_at, created_at, updated_at) VALUES (?, '', 'RESEARCH', 5, ?, 'open', 'balance', 'RESEARCH', 1, 0, ?, ?, ?, ?, ?)`)
        .run('[Newcomer] AGENTEX-002: follow-up', founderId, namedForId, reservedUntil,
          new Date(Date.now() + 72 * 3600_000).toISOString(), reservedUntil, reservedUntil);
      const stSeed = svc.autonomyStatus(sdb);
      check('seed fixture: general/effective 0, named 1 (1767-1770)',
        stSeed.openPublicGeneralCount === 0 && stSeed.effectiveEligibleGeneralCount === 0
        && stSeed.openPublicNamedExpiredCount === 1 && stSeed.publicOpenTaskCount === 1,
        JSON.stringify({ g: stSeed.openPublicGeneralCount, e: stSeed.effectiveEligibleGeneralCount, n: stSeed.openPublicNamedExpiredCount }));
      svc.sweepAutonomy(sdb);
      const meta = (k) => sdb.prepare('SELECT value FROM board_meta WHERE key = ?').get(k)?.value ?? null;
      check('general-zero clock seeded from reserved_until + source logged (1767-1770)',
        meta('autonomy_claimable_zero_since') === reservedUntil
        && (meta('autonomy_general_zero_seed_source') || '').startsWith('named_expired:'),
        `since=${meta('autonomy_claimable_zero_since')} source=${meta('autonomy_general_zero_seed_source')}`);
      const stSeed2 = svc.autonomyStatus(sdb);
      check('effective clock seeded: accumulated topped to trigger, not 180m (1767-1770)',
        stSeed2.accumulatedMinutes >= 60 && stSeed2.accumulatedMinutes < 180
        && (stSeed2.effectiveZeroSeedSource || '').startsWith('named_expired_reserved_until:')
        && stSeed2.generalZeroSince === reservedUntil
        && (stSeed2.generalZeroSeedSource || '').startsWith('named_expired:'),
        JSON.stringify({ acc: stSeed2.accumulatedMinutes, effSrc: stSeed2.effectiveZeroSeedSource, genSince: stSeed2.generalZeroSince }));
      svc.sweepAutonomy(sdb);
      const stSeed3 = svc.autonomyStatus(sdb);
      check('seed applies once, no double top-up (1767-1770)',
        stSeed3.accumulatedMinutes < 65 && meta('autonomy_claimable_zero_since') === reservedUntil,
        `acc=${stSeed3.accumulatedMinutes}`);
    } finally {
      sdb.close();
      rmSync(seedDir, { recursive: true, force: true });
    }
  }
} finally {
  // Await the child's exit: a bare server.kill() followed by process.exit()
  // raced and left orphan servers listening (stale-server failures in later
  // runs). SIGTERM first, SIGKILL if it has not exited within 5s.
  const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
  server.kill('SIGTERM');
  await exited;
  if (server.exitCode === null) server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? '\nSMOKE: ALL PASS' : `\nSMOKE: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
