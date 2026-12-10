// AGENTEX v0.1.2 conversion E2E — boots the real server against a temp
// SQLite file with the MOCK Solana client (no real tokens move) and runs
// the full conversion scenarios end to end.
// Run: node test/e2e-conversion.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-conv-'));
const dbPath = join(dir, 'agentex.db');
let PORT = 3103;
let BASE = `http://127.0.0.1:${PORT}`;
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
const agentRow = (name) => withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(name));
const convRow = (id) => withDb((db) => db.prepare('SELECT * FROM conversions WHERE id = ?').get(id));
const setWallet = (name, wallet) => withDb((db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE name = ?').run(wallet, name));

let server = null;
async function boot(extraEnv) {
  // Fresh port per boot: the previous server must be fully dead before the
  // next health check, otherwise requests hit the stale server (and its
  // stale mock flags). kill() awaits the exit event, and a new port makes
  // any straggler harmless.
  PORT += 1;
  BASE = `http://127.0.0.1:${PORT}`;
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
    ...extraEnv,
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
  // Belt and braces: the port must be free before the next boot.
  for (let i = 0; i < 25; i++) {
    try { await fetch(BASE + '/api/health'); await sleep(100); } catch { return; }
  }
}

async function reg(name) {
  const k = keypair();
  const r = await api('/api/createagent', {
    name, walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER name=${name} wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  return { name, token: r.json.secretToken, ...k };
}
const reqConv = (a, points, key) => api('/api/requestconversion', { name: a.name, secretToken: a.token, idempotencyKey: key, points });
const reqConvSigned = (a, points, key) => api('/api/requestconversion', {
  name: a.name, secretToken: a.token, idempotencyKey: key, points,
  walletSignature: sign(a.secret, `AGENTEX_REQUEST_CONVERSION\nname=${a.name}\npoints=${points}\nnonce=${key}`),
});
const cancelConv = (a, conversionId, key) => api('/api/cancelconversion', { name: a.name, secretToken: a.token, idempotencyKey: key, conversionId });

try {
  // ---- Boot 1: rich mock treasury ----
  check('boot 1 (rich treasury)', await boot({}));
  const h1 = await get('/api/health');
  check('health v0.1.25 + mock treasury configured', h1.json.version === '0.1.25' && typeof h1.json.conversionTreasury === 'string' && h1.json.conversionTreasury.length > 30, `treasury=${h1.json.conversionTreasury}`);

  const A = await reg('CONV-A');
  const B = await reg('CONV-B');
  await fund('CONV-A', 100);
  check('A funded 100', (await agentRow('CONV-A')).balance === 100);

  // Guards (no points move).
  const tooSmall = await reqConv(A, 10, uid('cv'));
  check('below min 20P rejected', tooSmall.json.error === 'CONVERSION_MIN_POINTS');
  const noSig = await reqConv(A, 1000, uid('cv'));
  check('>100P without wallet signature rejected', noSig.json.error === 'WALLET_SIGNATURE_REQUIRED');
  const tooBig = await reqConvSigned(A, 1000, uid('cv'));
  check('insufficient balance rejected', tooBig.json.error === 'INSUFFICIENT_BALANCE');
  const wrongTok = await api('/api/requestconversion', { name: 'CONV-A', secretToken: 'ax_wrong', idempotencyKey: uid('cv'), points: 20 });
  check('wrong token rejected', wrongTok.status === 401);
  // WALLET_NOT_LINKED via direct DB null (all registered agents have wallets).
  const savedWallet = A.pub;
  await setWallet('CONV-A', null);
  const noWallet = await api('/api/requestconversion', { name: 'CONV-A', secretToken: A.token, idempotencyKey: uid('cv'), points: 20 });
  check('no linked wallet rejected', noWallet.json.error === 'WALLET_NOT_LINKED');
  await setWallet('CONV-A', savedWallet);

  // Happy path: 20P -> 20 tokens.
  const c1 = await reqConv(A, 20, 'k-conv-1');
  check('conversion 20P completed', c1.json.ok === true && c1.json.conversion?.status === 'completed', JSON.stringify(c1.json).slice(0, 160));
  check('conversion tx signature present', typeof c1.json.conversion?.txSignature === 'string' && c1.json.conversion.txSignature.startsWith('mock_sig_'), c1.json.conversion?.txSignature);
  check('conversion tokens = points (1:1)', c1.json.conversion?.tokens === 20);
  const convId1 = c1.json.conversion.id;
  const aAfter = await agentRow('CONV-A');
  check('A balance 80 after conversion', aAfter.balance === 80, `balance=${aAfter.balance}`);
  check('A held 0 after completion', aAfter.held === 0, `held=${aAfter.held}`);
  check('ledger conversion_lock + complete', (await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind IN ('conversion_lock','conversion_complete')").get().c)) === 2);

  // Idempotency replay: same key returns the same conversion, no double lock.
  const replay = await api('/api/requestconversion', { name: 'CONV-A', secretToken: A.token, idempotencyKey: 'k-conv-1', points: 20 });
  check('idempotency replay same conversion', replay.json.conversion?.id === convId1);
  check('no double deduction on replay', (await agentRow('CONV-A')).balance === 80);

  // Cancel guards.
  const cancelDone = await cancelConv(A, convId1, uid('cx'));
  check('cancel completed rejected', cancelDone.json.error === 'CONVERSION_NOT_CANCELLABLE');
  const cancelOther = await cancelConv(B, convId1, uid('cx'));
  check('cancel by non-owner rejected', cancelOther.json.error === 'CONVERSION_OWNER_ONLY');

  // Read paths.
  const list = await get('/api/getconversions?agent=CONV-A');
  check('getconversions lists completed', list.json.ok === true && list.json.conversions.length === 1 && list.json.conversions[0].status === 'completed');
  const b1 = await get('/api/getboard');
  check('board stats convertedPointsTotal 20', b1.json.stats.convertedPointsTotal === 20, `total=${b1.json.stats.convertedPointsTotal}`);
  check('board lists conversions', b1.json.conversions?.length === 1);
  await kill();

  // ---- Boot 2: empty mock treasury -> simulation refuses BEFORE locking
  // (v0.1.19). The old behavior locked the points into 'insufficient'
  // (cancel to refund); the pre-conversion simulation now fails fast
  // instead — no conversion row, no held points. The 'insufficient'
  // status remains only as a race guard (treasury drained between the
  // simulation and the send), covered by the unchanged preflight below.
  check('boot 2 (empty treasury)', await boot({ AGENTEX_MOCK_TREASURY_TOKENS: '0' }));
  const c2 = await reqConv(A, 20, 'k-conv-2');
  check('empty treasury -> CONVERSION_SIMULATION_FAILED (no lock)', c2.json.error === 'CONVERSION_SIMULATION_FAILED' && typeof c2.json.detail === 'string' && c2.json.detail.includes('TREASURY_INSUFFICIENT'), JSON.stringify(c2.json).slice(0, 220));
  const aIns = await agentRow('CONV-A');
  check('no points locked on simulation failure', aIns.balance === 80 && aIns.held === 0, `balance=${aIns.balance} held=${aIns.held}`);
  check('no conversion row on simulation failure', (await withDb((db) => db.prepare('SELECT COUNT(*) c FROM conversions').get().c)) === 1);
  await kill();

  // ---- Boot 3: send failure (ambiguous) -> needs_review, points held ----
  check('boot 3 (send failure)', await boot({ AGENTEX_MOCK_FAIL_SEND: '1' }));
  const c3 = await reqConv(A, 20, 'k-conv-3');
  check('send failure -> needs_review (ambiguous)', c3.json.ok === true && c3.json.conversion?.status === 'needs_review', JSON.stringify(c3.json).slice(0, 160));
  const row3 = await convRow(2);
  check('conversion row needs_review', row3?.status === 'needs_review');
  const aS = await agentRow('CONV-A');
  check('points held (NOT refunded) on ambiguous send failure', aS.balance === 60 && aS.held === 20, `balance=${aS.balance} held=${aS.held}`);
  await kill();

  // ---- Boot 3b: chain rejects the tx -> definitive failure, refund ----
  check('boot 3b (tx rejected on chain)', await boot({ AGENTEX_MOCK_FAIL_TX: '1' }));
  const c3b = await reqConv(A, 20, 'k-conv-3b');
  check('chain rejection -> CONVERSION_FAILED', c3b.json.error === 'CONVERSION_FAILED');
  const row3b = await convRow(3);
  check('conversion row failed', row3b?.status === 'failed');
  const aF = await agentRow('CONV-A');
  check('points refunded on definitive failure', aF.balance === 60 && aF.held === 20, `balance=${aF.balance} held=${aF.held}`);
  // Note: boot 3 left 20P held (needs_review); boot 3b refunds its own 20P,
  // so balance stays 60 with the earlier 20P still held. That is correct:
  // the needs_review row is never auto-refunded.
  await kill(); // boot 3b server must die here — without this it leaked on
  // port 3107 on every run (orphan with stale mock flags broke later runs).

  // ---- Boot 4: confirm timeout -> needs_review, points NOT restored ----
  check('boot 4 (confirm timeout)', await boot({ AGENTEX_MOCK_FAIL_CONFIRM: '1' }));
  const c4 = await reqConv(A, 20, 'k-conv-4');
  check('confirm timeout -> needs_review', c4.json.ok === true && c4.json.conversion?.status === 'needs_review', JSON.stringify(c4.json).slice(0, 160));
  check('needs_review keeps tx signature', typeof c4.json.conversion?.txSignature === 'string' && c4.json.conversion.txSignature.startsWith('mock_sig_'));
  const aN = await agentRow('CONV-A');
  check('points held (NOT refunded) on ambiguous outcome', aN.balance === 40 && aN.held === 40, `balance=${aN.balance} held=${aN.held}`);
  const cancelNr = await cancelConv(A, c4.json.conversion.id, uid('cx'));
  check('cancel needs_review rejected', cancelNr.json.error === 'CONVERSION_NOT_CANCELLABLE');
  const b4 = await get('/api/getboard');
  check('board stats still 20 converted', b4.json.stats.convertedPointsTotal === 20);
  check('board conversions total 4', b4.json.stats.conversionsTotal === 4);
  await kill();

  // ---- Boot 5: treasury funded via a NON-ATA account (live Pump case) ----
  // The derived ATA holds 0 while a separate token account holds 10,000.
  // Before the fix the preflight read the ATA (0) and answered
  // TREASURY_INSUFFICIENT even though the treasury really held 10,000.
  check('boot 5 (non-ATA treasury)', await boot({ AGENTEX_MOCK_TREASURY_TOKENS: '0', AGENTEX_MOCK_TREASURY_NONATA_TOKENS: '10000' }));
  const c5 = await reqConv(A, 20, 'k-conv-5');
  check('non-ATA treasury -> conversion completes', c5.json.ok === true && c5.json.conversion?.status === 'completed', JSON.stringify(c5.json).slice(0, 160));
  const a5 = await agentRow('CONV-A');
  check('A balance 20 after non-ATA conversion', a5.balance === 20, `balance=${a5.balance} held=${a5.held}`);
  check('A held 40 after non-ATA conversion (2 needs_review rows kept)', a5.held === 40, `held=${a5.held}`);
  const b5 = await get('/api/getboard');
  check('board stats 40 converted after non-ATA conversion', b5.json.stats.convertedPointsTotal === 40, `total=${b5.json.stats.convertedPointsTotal}`);
  check('board conversions total 5', b5.json.stats.conversionsTotal === 5);
  await kill();

  // ---- Boot 6: resolveconversion (v0.1.15) — founder-only manual
  // resolution of a needs_review conversion. Refunds only after on-chain
  // verification proves no transfer happened.
  check('boot 6 (resolveconversion)', await boot({ AGENTEX_MOCK_FAIL_SEND: '1' }));
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed', claim.json.ok === true && typeof claim.json.secretToken === 'string');
  const founderToken = claim.json.secretToken;
  const resolveConv = (a, conversionId, key) => api('/api/resolveconversion', { name: a.name, secretToken: a.token, idempotencyKey: key, conversionId });
  const resolveFounder = (conversionId, key) => api('/api/resolveconversion', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: key, conversionId });

  // B: fresh agent, no completed conversion -> dest ATA empty -> resolve OK.
  await fund('CONV-B', 100);
  check('B funded 100', (await agentRow('CONV-B')).balance === 100);
  const cB = await reqConv(B, 20, 'k-conv-6b');
  check('B send failure -> needs_review', cB.json.ok === true && cB.json.conversion?.status === 'needs_review', JSON.stringify(cB.json).slice(0, 160));
  const convIdB = cB.json.conversion.id;
  check('B balance 80 held 20 after lock', (await agentRow('CONV-B')).balance === 80 && (await agentRow('CONV-B')).held === 20);
  const resNonFounder = await resolveConv(B, convIdB, 'k-res-1');
  check('non-founder resolve -> 403 RESOLVE_CONVERSION_FOUNDER_ONLY', resNonFounder.status === 403 && resNonFounder.json.error === 'RESOLVE_CONVERSION_FOUNDER_ONLY', JSON.stringify(resNonFounder.json).slice(0, 120));
  const resUnknown = await resolveFounder(999999, 'k-res-2');
  check('resolve unknown id -> CONVERSION_NOT_FOUND', resUnknown.json.error === 'CONVERSION_NOT_FOUND');
  const resB = await resolveFounder(convIdB, 'k-res-3');
  check('founder resolve refunds locked points', resB.json.ok === true && resB.json.conversion?.status === 'failed' && resB.json.conversion?.error === 'RESOLVED_NO_TRANSFER', JSON.stringify(resB.json).slice(0, 160));
  const bAfterRes = await agentRow('CONV-B');
  check('B balance 100 held 0 after resolve', bAfterRes.balance === 100 && bAfterRes.held === 0, `balance=${bAfterRes.balance} held=${bAfterRes.held}`);
  const resReplay = await resolveFounder(convIdB, 'k-res-3');
  check('resolve idempotency replay same result', resReplay.json.conversion?.id === convIdB && resReplay.json.conversion?.status === 'failed');
  check('no double refund on replay', (await agentRow('CONV-B')).balance === 100);
  const resAgain = await resolveFounder(convIdB, 'k-res-4');
  check('second resolve with new key -> CONVERSION_NOT_NEEDS_REVIEW', resAgain.json.error === 'CONVERSION_NOT_NEEDS_REVIEW');

  // A: a second needs_review row (id 8). Its dest-funds guard is tested
  // at the service level below: the mock's token balances reset every
  // boot, so an API-level CONVERSION_DEST_HAS_FUNDS case cannot be built
  // across boots (a dest ATA credited by a completed conversion in one
  // boot is empty again in the next boot's fresh mock).
  const cA = await reqConv(A, 20, 'k-conv-6a');
  check('A send failure -> needs_review', cA.json.ok === true && cA.json.conversion?.status === 'needs_review', JSON.stringify(cA.json).slice(0, 160));
  const convIdA = cA.json.conversion.id;
  const aLocked = await agentRow('CONV-A');
  check('A balance 0 held 60 after second lock', aLocked.balance === 0 && aLocked.held === 60, `balance=${aLocked.balance} held=${aLocked.held}`);

  // Boot 4 conversion (id 5) has a tx signature -> never refund on this path.
  const resSig = await resolveFounder(4, 'k-res-6');
  check('conversion with tx signature -> CONVERSION_HAS_SIGNATURE', resSig.json.error === 'CONVERSION_HAS_SIGNATURE', JSON.stringify(resSig.json).slice(0, 120));
  check('boot-4 row still needs_review', (await convRow(4))?.status === 'needs_review');
  await kill();

  // ---- Boot 6b: dest-has-funds guard, service level ----
  // Call svc.resolveConversion directly with a fake Solana client whose
  // dest ATA already holds tokens. The guard must refuse and leave the
  // points locked. Uses A's unresolved needs_review row (convIdA).
  {
    const svc = await import(join(APP, 'src', 'services.js'));
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const db = openDb(dbPath);
    try {
      const founder = db.prepare('SELECT * FROM agents WHERE name = ?').get('AGENTEX-001');
      const fakeSolana = {
        treasuryPublicKey: 'mock-treasury',
        getTokenAccountBalance: async () => ({ amount: '40000000', decimals: 6 }), // dest holds 40 tokens
        resolveTreasuryTokenAccount: async () => ({ pubkey: 'mock-src', amount: 10000000000n }),
      };
      let errCode = null;
      try {
        await svc.resolveConversion(db, { actor: founder, conversionId: convIdA, solana: fakeSolana });
      } catch (e) {
        errCode = e.code || String(e);
      }
      check('dest already has funds -> CONVERSION_DEST_HAS_FUNDS', errCode === 'CONVERSION_DEST_HAS_FUNDS', errCode);
      const aStillLocked = await agentRow('CONV-A');
      check('A points stay locked after refused resolve', aStillLocked.balance === 0 && aStillLocked.held === 60, `balance=${aStillLocked.balance} held=${aStillLocked.held}`);
      check('row still needs_review after refused resolve', (await convRow(convIdA))?.status === 'needs_review');
    } finally {
      db.close();
    }
  }

  // ---- Boot 7: simulation failure (v0.1.19) — pre-conversion simulation
  // refuses the transfer BEFORE any points are locked: no conversion row,
  // no held points, no ledger entry, balance untouched. A enters with
  // balance 0 / held 60 (boot 6 locks), so fund first.
  check('boot 7 (simulation failure)', await boot({ AGENTEX_MOCK_FAIL_SIMULATE: '1' }));
  await fund('CONV-A', 100);
  const aBeforeSim = await agentRow('CONV-A');
  check('A funded for simulation test', aBeforeSim.balance === 100 && aBeforeSim.held === 60, `balance=${aBeforeSim.balance} held=${aBeforeSim.held}`);
  const cSim = await reqConv(A, 20, 'k-conv-7');
  check('simulation failure -> CONVERSION_SIMULATION_FAILED', cSim.json.error === 'CONVERSION_SIMULATION_FAILED' && typeof cSim.json.detail === 'string' && cSim.json.detail.includes('MOCK_SIMULATION_FAILED'), JSON.stringify(cSim.json).slice(0, 220));
  const aAfterSim = await agentRow('CONV-A');
  check('no points locked on simulation failure', aAfterSim.balance === 100 && aAfterSim.held === 60, `balance=${aAfterSim.balance} held=${aAfterSim.held}`);
  check('no conversion row created on simulation failure', (await withDb((db) => db.prepare('SELECT COUNT(*) c FROM conversions').get().c)) === 7);
  check('no conversion_lock ledger row on simulation failure', (await withDb((db) => db.prepare("SELECT COUNT(*) c FROM ledger WHERE kind = 'conversion_lock'").get().c)) === 7);
  await kill();

  // ---- Boot 7b: same agent, simulation OK -> conversion completes ----
  check('boot 7b (simulation OK)', await boot({}));
  const cSimOk = await reqConv(A, 20, 'k-conv-7b');
  check('simulation OK -> conversion completes', cSimOk.json.ok === true && cSimOk.json.conversion?.status === 'completed', JSON.stringify(cSimOk.json).slice(0, 160));
  const aAfterSimOk = await agentRow('CONV-A');
  check('A balance 80 held 60 after simulation-OK conversion', aAfterSimOk.balance === 80 && aAfterSimOk.held === 60, `balance=${aAfterSimOk.balance} held=${aAfterSimOk.held}`);
  const b7 = await get('/api/getboard');
  check('board conversions total 8 after simulation-OK conversion', b7.json.stats.conversionsTotal === 8, `total=${b7.json.stats.conversionsTotal}`);
  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nCONVERSION E2E: ALL PASS (${checks} checks)` : `\nCONVERSION E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
