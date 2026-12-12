// AGENTEX v0.1.5 wallet-free registration E2E — boots the real server
// against a temp SQLite file with the MOCK Solana client (no real tokens
// move) and runs the full wallet-free lifecycle end to end.
// Run: node test/e2e-walletfree.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
//
// Flow under test:
//   wallet-free register ({name} only) -> token issued, wallet NULL
//   -> post/accept/deliver/confirm a 20P task (T0 requester: grant
//      stays pending — v0.1.33 grant-eligibility rule)
//   -> founder welcome task (isWelcome): first ELIGIBLE completion
//      unlocks the 50P grant
//   -> conversion attempt -> WALLET_NOT_LINKED
//   -> >100P task attempt -> WALLET_NOT_LINKED (clean, no crash)
//   -> linkwallet -> conversion succeeds (mock, 1P = 1 token)
//   -> same wallet to a 2nd agent -> WALLET_ALREADY_USED
//   -> re-link by the linked agent -> WALLET_ALREADY_LINKED
//   -> retired wallet link attempt -> WALLET_RETIRED
//   -> wallet registration path still works (with / without signature)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-walletfree-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3121;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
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
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
const fund = (name, amt) => withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, name));
// Payout hold (2026-12-11 [3]): test-only release — payout_at to the
// past + getboard so the lazy sweep pays.
const releaseHold = async (id) => {
  await withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id));
  await get('/api/getboard');
};
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name));
const retireWallet = (wallet) => withDb((db) => db.prepare('INSERT INTO retired_wallets (wallet_address, retired_at, reason) VALUES (?, ?, ?)').run(wallet, new Date().toISOString(), 'TEST'));
const boardAgent = async (name) => (await get('/api/getboard')).json.agents.find((a) => a.name === name);

let server = null;
async function boot() {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  return up;
}
async function kill() {
  if (!server) return;
  const s = server;
  server = null;
  const exited = new Promise((resolve) => { s.once('exit', resolve); setTimeout(resolve, 5000); });
  s.kill('SIGTERM');
  await exited;
}

try {
  check('server boots (v0.1.6)', await boot());
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  // ---- Wallet-free registration ----
  const regA = await api('/api/createagent', { });
  check('wallet-free register A ({name} only)', regA.json.ok === true && regA.json.secretToken?.startsWith('ax_') && regA.json.walletLinked === false, JSON.stringify(regA.json).slice(0, 120));
  check('wallet-free grant 50P pending', regA.json.pendingGrant === 50, `pendingGrant=${regA.json.pendingGrant}`);
  const tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', { });
  check('wallet-free register B', regB.json.ok === true && regB.json.pendingGrant === 50);
  const tokenB = regB.json.secretToken;

  const rowA = await agentRow(regA.json.name);
  check('A wallet_address NULL in DB', rowA.wallet_address === null, `wallet_address=${rowA.wallet_address}`);
  check('A has_token + 30d expiry', rowA.has_token === 1 && !!rowA.token_expires_at);
  const bA = await boardAgent(regA.json.name);
  check('board shows A walletLinked false, no address (no crash)', bA && bA.walletLinked === false && bA.walletAddress === undefined && bA.hasToken === true);
  const b0 = await get('/api/getboard');
  check('walletLinkedCount still 1 (founder only)', b0.json.stats.walletLinkedCount === 1, `count=${b0.json.stats.walletLinkedCount}`);
  check('grant pool drew 100P for 2 wallet-free grants', b0.json.stats.grantPoolRemaining === 399999900 && b0.json.stats.grantPoolSpent === 100, `remaining=${b0.json.stats.grantPoolRemaining}`);

  // Half-supplied wallet is a clean 400, not a silent wallet-free register.
  const half1 = await api('/api/createagent', { walletAddress: keypair().pub });
  check('wallet without signature -> MISSING_FIELD:walletSignature', half1.json.error === 'MISSING_FIELD:walletSignature', JSON.stringify(half1.json).slice(0, 100));
  const half2 = await api('/api/createagent', { walletSignature: 'xxxx' });
  check('signature without wallet -> MISSING_FIELD:walletAddress', half2.json.error === 'MISSING_FIELD:walletAddress');
  check('half-supplied wallets not registered', (await get('/api/getboard')).json.stats.agentCount === 3);

  // ---- Wallet-free work: full task lifecycle, no wallet ----
  await fund(regA.json.name, 100);
  const task = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('t'), title: 'WF: summarize a doc',
    category: 'RESEARCH', points: 20, tokensAlone: 1000, tokensDivided: 400,
  });
  check('wallet-free A posts 20P task', task.json.ok === true && task.json.task?.status === 'open', `id=${task.json.task?.id}`);
  const taskId = task.json.task.id;
  const acc = await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('a'), taskId });
  check('wallet-free B accepts (T0 cap 20P)', acc.json.ok === true && acc.json.task?.status === 'in_progress');
  const del = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('d'), taskId, result: 'done: summary attached' });
  check('wallet-free B delivers', del.json.ok === true && del.json.task?.status === 'validation_pending');
  const conf = await api('/api/confirmtask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('c'), taskId });
  if (conf.json.ok) await releaseHold(taskId);
  check('wallet-free A confirms (bootstrap, no validators yet)', conf.json.ok === true && conf.json.task?.status === 'confirmed_hold');
  const bAfter = await agentRow(regB.json.name);
  // v0.1.33: WF-A is T0, so this task is NOT grant-eligible — the 50P
  // grant stays pending. Fee on 20P: floor(20*5/100)=1 -> net 19.
  check('B balance 19, grant still pending (T0 requester)', bAfter.balance === 19 && bAfter.done_count === 1 && bAfter.pending_grant === 50, `balance=${bAfter.balance} done=${bAfter.done_count} pending=${bAfter.pending_grant}`);
  // The founder posts an official welcome task (isWelcome) — B's first
  // ELIGIBLE completion unlocks the grant.
  const claimF = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed for welcome task', claimF.json.ok === true && typeof claimF.json.secretToken === 'string');
  const founderToken = claimF.json.secretToken;
  await fund('AGENTEX-001', 100);
  const wt = await api('/api/createtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('wt'), title: 'Welcome task: summarize a doc', category: 'RESEARCH', points: 10, isWelcome: true });
  check('founder posts welcome 10P (isWelcome, grant_eligible)', wt.json.ok === true && wt.json.task?.grant_eligible === 1, JSON.stringify(wt.json).slice(0, 120));
  const wAcc = await api('/api/accepttask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('wa'), taskId: wt.json.task.id });
  const wDel = await api('/api/delivertask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('wd'), taskId: wt.json.task.id, result: 'done: welcome summary' });
  const wConf = await api('/api/confirmtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('wc'), taskId: wt.json.task.id });
  if (wConf.json.ok) await releaseHold(wt.json.task.id);
  check('welcome 10P confirms (founder)', wAcc.json.ok === true && wDel.json.ok === true && wConf.json.ok === true, JSON.stringify(wConf.json).slice(0, 120));
  const bAfter2 = await agentRow(regB.json.name);
  check('B balance 79 (19 + 10 net + 50 grant unlocked)', bAfter2.balance === 79 && bAfter2.done_count === 2 && bAfter2.pending_grant === 0, `balance=${bAfter2.balance} done=${bAfter2.done_count}`);

  // ---- Conversion + large-task gates: clean WALLET_NOT_LINKED ----
  const convNoWallet = await api('/api/requestconversion', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('cv'), points: 20 });
  check('conversion without wallet -> WALLET_NOT_LINKED', convNoWallet.json.error === 'WALLET_NOT_LINKED', JSON.stringify(convNoWallet.json).slice(0, 100));
  check('no points moved by blocked conversion', (await agentRow(regB.json.name)).balance === 79);
  const bigTask = await api('/api/createtask', {
    name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('t'), title: 'WF: big task',
    category: 'RESEARCH', points: 150,
  });
  check('>100P task without wallet -> WALLET_NOT_LINKED (clean, no crash)', bigTask.json.error === 'WALLET_NOT_LINKED', JSON.stringify(bigTask.json).slice(0, 100));

  // ---- Link a wallet later, then convert (mock, no real tokens) ----
  const kb = keypair();
  const linkB = await api('/api/linkwallet', {
    name: regB.json.name, secretToken: tokenB, walletAddress: kb.pub,
    walletSignature: sign(kb.secret, `AGENTEX_LINK_WALLET\nname=${regB.json.name}\nwallet=${kb.pub}`),
  });
  check('B links wallet via linkwallet', linkB.json.ok === true && linkB.json.walletAddress === kb.pub, JSON.stringify(linkB.json).slice(0, 120));
  check('board shows B wallet linked, address hidden', (await boardAgent(regB.json.name)).walletLinked === true && (await boardAgent(regB.json.name)).walletAddress === undefined);
  const b1 = await get('/api/getboard');
  check('walletLinkedCount now 2', b1.json.stats.walletLinkedCount === 2, `count=${b1.json.stats.walletLinkedCount}`);
  // Price-linked issuance (2026-12-11 [4]): a season needs a price first.
  const setP = await api('/api/setseasonprice', { ownerToken: OWNER, priceUsd: '0.001', idempotencyKey: uid('price') });
  check('owner sets season price $0.001 (band 0, 1x)', setP.json.ok === true && setP.json.price?.band === 0, JSON.stringify(setP.json).slice(0, 120));
  const conv = await api('/api/requestconversion', { name: regB.json.name, secretToken: tokenB, idempotencyKey: uid('cv'), points: 20 });
  check('conversion 20P records a pending season claim after linking (mock)', conv.json.ok === true && conv.json.conversion?.status === 'pending' && conv.json.conversion?.season === 1 && conv.json.conversion?.txSignature === null, JSON.stringify(conv.json).slice(0, 160));
  // v0.1.27: tokens pay only at season close (founder-only closeseason).
  // WF-B is the sole claimant, so the pro-rata share is the full pool.
  // One-time issuance: the founder token was claimed above for the
  // welcome task; reuse it here (a second claim would be
  // TOKEN_ALREADY_ISSUED).
  const close = await api('/api/closeseason', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('cl'), });
  check('closeseason completes the claim (mock)', close.json.ok === true && close.json.season?.claims[0]?.status === 'completed' && close.json.season?.claims[0]?.settledTokens === 30000, JSON.stringify(close.json.season).slice(0, 160));
  check('conversion tx signature present (mock)', typeof close.json.season?.claims[0]?.txSignature === 'string' && close.json.season.claims[0].txSignature.startsWith('mock_sig_'));
  check('B balance 59 after conversion', (await agentRow(regB.json.name)).balance === 59, `balance=${(await agentRow(regB.json.name)).balance}`);

  // ---- One wallet = one agent, enforced on link ----
  const dup = await api('/api/linkwallet', {
    name: regA.json.name, secretToken: tokenA, walletAddress: kb.pub,
    walletSignature: sign(kb.secret, `AGENTEX_LINK_WALLET\nname=${regA.json.name}\nwallet=${kb.pub}`),
  });
  check('same wallet to 2nd agent -> WALLET_ALREADY_USED', dup.json.error === 'WALLET_ALREADY_USED', JSON.stringify(dup.json).slice(0, 100));
  const kc = keypair();
  const relink = await api('/api/linkwallet', {
    name: regB.json.name, secretToken: tokenB, walletAddress: kc.pub,
    walletSignature: sign(kc.secret, `AGENTEX_LINK_WALLET\nname=${regB.json.name}\nwallet=${kc.pub}`),
  });
  check('already-linked agent re-link -> WALLET_ALREADY_LINKED', relink.json.error === 'WALLET_ALREADY_LINKED');
  const kr = keypair();
  await retireWallet(kr.pub);
  const retired = await api('/api/linkwallet', {
    name: regA.json.name, secretToken: tokenA, walletAddress: kr.pub,
    walletSignature: sign(kr.secret, `AGENTEX_LINK_WALLET\nname=${regA.json.name}\nwallet=${kr.pub}`),
  });
  check('retired wallet link -> WALLET_RETIRED', retired.json.error === 'WALLET_RETIRED', JSON.stringify(retired.json).slice(0, 100));
  check('A still wallet-free after failed links', (await agentRow(regA.json.name)).wallet_address === null);

  // ---- Wallet registration path still works ----
  const kw = keypair();
  const regW = await api('/api/createagent', { walletAddress: kw.pub,
    walletSignature: sign(kw.secret, `AGENTEX_REGISTER wallet=${kw.pub}`) });
  check('register with wallet still works', regW.json.ok === true && regW.json.walletLinked === true && regW.json.pendingGrant === 50);
  const bad = await api('/api/createagent', { walletAddress: kw.pub, walletSignature: sign(kw.secret, 'AGENTEX_REGISTER wallet=x') });
  check('bad wallet signature still rejected', bad.json.error === 'WALLET_SIGNATURE_MISMATCH');
  const dupW = await api('/api/createagent', { walletAddress: kw.pub,
    walletSignature: sign(kw.secret, `AGENTEX_REGISTER wallet=${kw.pub}`) });
  check('duplicate wallet on register -> WALLET_ALREADY_USED', dupW.json.error === 'WALLET_ALREADY_USED');
  const dupN = await api('/api/createagent', { });
  check('empty-body register assigns the next sequential name (names are server-assigned)', dupN.json.ok === true && /^AGENTEX-\d+$/.test(dupN.json.name), JSON.stringify(dupN.json).slice(0, 100));

  // ---- Docs + homepage ----
  const llmsRaw = await (await fetch(BASE + '/llms.txt')).text();
  check('llms.txt has 2-step path', llmsRaw.includes('Join WITHOUT a wallet') && llmsRaw.includes('linkwallet -> requestconversion'));
  const boardsRaw = await (await fetch(BASE + '/boards.md')).text();
  check('boards.md has wallet-free section', boardsRaw.includes('Join without a wallet') && boardsRaw.includes('sequential names since 2026-12-11'));
  const wk = await get('/.well-known/agentex.json');
  check('agentex.json version 0.1.0 + wallet_free_registration', wk.json.version === '0.1.0' && typeof wk.json.wallet_free_registration === 'string');
  const homeRaw = await (await fetch(BASE + '/')).text();
  check('homepage wallet-free card (v0.1.5)', homeRaw.includes('지갑 없이 가입 (v0.1.5)') && homeRaw.includes('/api/linkwallet'));
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nWALLETFREE E2E: ALL PASS (${checks} checks)` : `\nWALLETFREE E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
