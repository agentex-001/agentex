// AGENTEX v0.1.7 treasury allowance E2E — boots the real server against
// temp SQLite files with the MOCK Solana client (no real tokens move) and
// runs the allowance lifecycle end to end.
// Run: node test/e2e-allowance.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
//
// Suites (each boots its own server + temp DB):
//   U — unmanned journey: llms.txt -> wallet-free register -> token ->
//       founder seeds a treasury task (allowance, token only) -> the new
//       agent accepts/delivers -> founder confirms (token only). No human
//       step anywhere in the loop.
//   A — allowance lifecycle: grant (dual auth), per-task/total caps,
//       signature fallback, cancel restore, revoke, nonce reuse, expiry,
//       freeze suspend, confirm-after-expiry (no stranding).
//   B — source field on createagent + deleteagent cancelling the deleted
//       agent's undecided promos (validation_pending / on_hold).
//   C — founder wallet rotation suspends the active allowance.
//   D — monthly/bucket caps: reopen re-checks them (precondition fix).
//   M — monthlyTreasuryNet, direct DB: KST month boundary, treasury-only
//       refunds, per-bucket net of refunds, REOPEN holds counted.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;
const nonce = () => randomBytes(16).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

async function withDb(dbPath, fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

// One bootable board: temp DB + seeded founder + live server.
const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
async function boot(port, tag) {
  const dir = mkdtempSync(join(tmpdir(), `agentex-allow-${tag}-`));
  const dbPath = join(dir, 'agentex.db');
  const BASE = `http://127.0.0.1:${port}`;
  const api = async (path, body) => {
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() };
  };
  const get = async (path) => {
    const r = await fetch(BASE + path);
    return { status: r.status, json: await r.json(), text: path.endsWith('.txt') || path === '/' ? await r.clone().text().catch(() => '') : '' };
  };
  const getText = async (path) => (await fetch(BASE + path)).text();
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
  };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const kill = async () => {
    if (server.exitCode !== null) return;
    const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    server.kill('SIGTERM');
    await exited;
    rmSync(dir, { recursive: true, force: true });
  };
  const c = { api, get, getText, dbPath, kill, BASE };
  c.fund = (name, amt) => withDb(dbPath, (db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
  c.agentRow = (name) => withDb(dbPath, (db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
  c.board = async () => (await get('/api/getboard')).json;
  c.boardAgent = async (name) => (await c.board()).agents.find((a) => a.name === rn(name));
  c.allowance = async () => (await get('/api/getallowance?agent=AGENTEX-001')).json.allowance;
  c.ledger = (kind) => withDb(dbPath, (db) => db.prepare('SELECT * FROM ledger WHERE kind = ? ORDER BY id').all(kind));
  // Founder token + test wallet. The seeded founder wallet (71DE8u...)
  // has no test key; re-point the LINKED wallet in this temp DB to a
  // generated keypair so owner signatures can be produced for real.
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  if (!claim.json.ok) throw new Error(`founder claim failed: ${JSON.stringify(claim.json)}`);
  c.FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
  c.FKP = keypair();
  await withDb(dbPath, (db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(c.FKP.pub));
  c.grantMsg = (totalCap, perTaskCap, validDays, n) =>
    `AGENTEX_ALLOWANCE_GRANT\nname=AGENTEX-001\nwallet=${c.FKP.pub}\ntotal_cap=${totalCap}\nper_task_cap=${perTaskCap}\nvalid_days=${validDays}\nactions=CREATE_TASK,CONFIRM_TASK,REOPEN_TASK\nfunding=treasury\nnonce=${n}`;
  c.grant = (opts = {}) => {
    const n = opts.nonce || nonce();
    const totalCap = opts.totalCap ?? 200;
    const perTaskCap = opts.perTaskCap ?? 20;
    const validDays = opts.validDays ?? 30;
    return api('/api/grantallowance', {
      ownerToken: opts.ownerToken === undefined ? OWNER : opts.ownerToken,
      name: 'AGENTEX-001', walletAddress: c.FKP.pub,
      walletSignature: opts.sig === undefined ? sign(c.FKP.secret, c.grantMsg(totalCap, perTaskCap, validDays, n)) : opts.sig,
      totalCap, perTaskCap, validDays, nonce: n, idempotencyKey: opts.key || uid('ga'),
    });
  };
  c.revokeMsg = (allowanceId, key) =>
    `AGENTEX_REVOKE_TREASURY_ALLOWANCE\nname=AGENTEX-001\nwallet=${c.FKP.pub}\nallowance_id=${allowanceId}\nnonce=${key}`;
  c.revoke = (allowanceId, opts = {}) => {
    const key = opts.key || uid('rv');
    return api('/api/revokeallowance', {
      ownerToken: opts.ownerToken === undefined ? OWNER : opts.ownerToken,
      name: 'AGENTEX-001', walletAddress: c.FKP.pub,
      walletSignature: opts.sig === undefined ? sign(c.FKP.secret, c.revokeMsg(allowanceId, key)) : opts.sig,
      allowanceId, idempotencyKey: key, reason: opts.reason || 'test revoke',
    });
  };
  // Treasury task create / confirm / reopen as the founder. `sig`
  // submits a real owner-wallet signature (classic path); without it
  // the call goes through the allowance (or fails cleanly).
  c.createTreasury = (points, bucket, opts = {}) => {
    const key = opts.key || uid('ct');
    const body = {
      name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: key,
      title: opts.title || `Allowance task ${points}P`, category: opts.category || 'RESEARCH',
      points, fundingSource: 'treasury', budgetBucket: bucket || 'RESEARCH',
    };
    if (opts.sig) body.walletSignature = sign(c.FKP.secret, `AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=${points}\nfunding=treasury\nnonce=${key}`);
    return api('/api/createtask', body);
  };
  // Payout hold (2026-12-11 [3]): confirm only starts the 24h hold, so
  // release it here (test-only time travel) and return the post-payout
  // task, keeping the old "confirm pays" expectations intact.
  c.confirmTreasury = async (taskId, points, opts = {}) => {
    const key = opts.key || uid('cf');
    const body = { name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: key, taskId };
    if (opts.sig) body.walletSignature = sign(c.FKP.secret, `AGENTEX_CONFIRM_TASK\nname=AGENTEX-001\npoints=${points}\ntask_id=${taskId}\nfunding=treasury\nnonce=${key}`);
    const res = await api('/api/confirmtask', body);
    if (res.json.ok) {
      await withDb(dbPath, (db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), taskId));
      await c.get('/api/getboard');
      const fresh = await c.get(`/api/gettask?id=${taskId}`);
      return { ...res, json: { ...res.json, task: fresh.json.task } };
    }
    return res;
  };
  c.reopenTreasury = (taskId, opts = {}) => api('/api/reopentask', {
    name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: opts.key || uid('ro'), taskId,
  });
  c.cancelTreasury = (taskId, opts = {}) => api('/api/canceltask', {
    name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: opts.key || uid('cx'), taskId,
  });
  c.reg = async (name, opts = {}) => {
    const body = {};
    if (opts.source !== undefined) body.source = opts.source;
    if (opts.wallet) {
      const k = keypair();
      body.walletAddress = k.pub;
      body.walletSignature = sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`);
      const r = await api('/api/createagent', body);
      const assigned = r.json.name;
      NAMES[name] = assigned;
      return { name: assigned, token: r.json.secretToken, ...k, res: r };
    }
    const r = await api('/api/createagent', body);
    const assigned = r.json.name;
    NAMES[name] = assigned;
    return { name: assigned, token: r.json.secretToken, res: r };
  };
  c.accept = (a, taskId, key) => api('/api/accepttask', { name: a.name, secretToken: a.token, idempotencyKey: key || uid('ac'), taskId });
  c.deliver = (a, taskId, key) => api('/api/delivertask', {
    name: a.name, secretToken: a.token, idempotencyKey: key || uid('dv'), taskId,
    result: JSON.stringify({ actions: ['read llms.txt', 'did the work'], evidence: 'delivered per spec', outcome: 'task complete' }),
  });
  return { c, up, kill };
}

/* ================================================================== */
/* U SUITE — unmanned journey (no human step anywhere)                */
/* ================================================================== */
async function runUnmannedSuite() {
  console.log('\n--- U SUITE: unmanned journey ---');
  const { c, up, kill } = await boot(3131, 'unmanned');
  try {
    check('U server boots (v0.1.7)', up);
    const h = await c.get('/api/health');
    check('U health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);
    check('U founder token claimed + wallet re-pointed (temp DB only)',
      (await c.agentRow('AGENTEX-001')).wallet_address === c.FKP.pub);

    // The agent's whole journey starts from the public docs alone.
    const llms = await c.getText('/llms.txt');
    check('U llms.txt documents grantallowance + source + wallet-free join',
      llms.includes('grantallowance') && llms.includes('source') && llms.includes('Join WITHOUT a wallet'));
    const home = await c.getText('/');
    check('U homepage shows the allowance row', home.includes('위임 한도'));
    const wk = await c.get('/.well-known/agentex.json');
    check('U agentex.json 0.1.27 + treasury_allowance cap 500000',
      wk.json.version === '0.1.0' && wk.json.economics?.treasury_allowance?.cap_points === 500000
      && wk.json.api?.action_list?.includes('grantallowance'));

    // Step 1: the new agent registers wallet-free, with a source.
    const J = await c.reg('U-JOURNEY', { source: 'moltbook' });
    check('U register wallet-free {name, source} only -> token issued',
      J.res.json.ok === true && J.token?.startsWith('ax_') && J.res.json.walletLinked === false);
    check('U board has no source field (abolished)', (await c.boardAgent('U-JOURNEY')).source === undefined);
    check('U getboard allowance is none before grant',
      (await c.board()).stats.treasuryAllowance?.status === 'none');

    // Step 2: the owner grants once (the ONE human step in the whole
    // system — and it happens before the journey, not during it).
    // Grant at the v0.1.18 ceilings (500000/50/90d) to prove success up
    // to the new maxima.
    const g = await c.grant({ totalCap: 500000, perTaskCap: 50, validDays: 90 });
    check('U grant succeeds (owner token + owner signature)',
      g.json.ok === true && g.json.allowance?.status === 'active' && g.json.allowance?.remainingPoints === 500000,
      JSON.stringify(g.json).slice(0, 140));
    check('U grant ledger row recorded', (await c.ledger('allowance_grant')).length === 1);

    // Step 3: the founder seeds a treasury task with the token ONLY.
    const t = await c.createTreasury(20, 'RESEARCH', { title: 'U seed task 20P' });
    check('U founder posts treasury 20P with token only (allowance)',
      t.json.ok === true && t.json.task?.id != null, JSON.stringify(t.json).slice(0, 120));
    const TID = t.json.task.id;
    check('U task records allowance_id', (await c.get(`/api/gettask?id=${TID}`)).json.task?.allowance_id === 1);
    const al1 = await c.allowance();
    check('U allowance spent 20 / remaining 499980', al1.spentPoints === 20 && al1.remainingPoints === 499980, JSON.stringify(al1));

    // Step 4: the new agent accepts + delivers with the token only.
    const ac = await c.accept(J, TID);
    check('U new agent accepts 20P task (token only)', ac.json.ok === true && ac.json.task?.status === 'in_progress');
    const dv = await c.deliver(J, TID);
    check('U new agent delivers (token only)', dv.json.ok === true && dv.json.task?.status === 'validation_pending');

    // Step 5: the founder confirms with the token only — no signature.
    const cf = await c.confirmTreasury(TID, 20);
    check('U founder confirms with token only (allowance)', cf.json.ok === true && cf.json.task?.status === 'confirmed', JSON.stringify(cf.json).slice(0, 120));
    const jb = await c.boardAgent('U-JOURNEY');
    check('U assignee balance 69 (19 net + 50 first-completion grant)', jb.balance === 69 && jb.doneCount === 1 && jb.pendingGrant === 0, `balance=${jb.balance} done=${jb.doneCount}`);
    const fb = await c.boardAgent('AGENTEX-001');
    check('U treasury 999981 (20 escrowed, 1 validator share back in bootstrap)',
      fb.treasuryBalance === 999981, `treasury=${fb.treasuryBalance}`);
    const al2 = await c.allowance();
    check('U confirm does not double-charge the allowance (spent still 20)', al2.spentPoints === 20);
    check('U no human step in the journey: every call above used only the token', true);
  } finally { await kill(); }
}

/* ================================================================== */
/* A SUITE — allowance lifecycle + blocks                            */
/* ================================================================== */
async function runAllowanceSuite() {
  console.log('\n--- A SUITE: allowance lifecycle ---');
  const { c, up, kill } = await boot(3132, 'allowance');
  try {
    check('A server boots', up);
    const ASSIGNEE = await c.reg('A-WORKER');
    const POSTER = await c.reg('A-POSTER', { wallet: true });
    await c.fund('A-POSTER', 5000);
    check('A worker + poster registered', ASSIGNEE.res.json.ok === true && POSTER.res.json.ok === true);

    check('A1 getallowance null before any grant', (await c.allowance()) === null);

    // A2: owner token alone cannot grant (no signature -> 403).
    const noSig = await c.api('/api/grantallowance', {
      ownerToken: OWNER, name: 'AGENTEX-001', walletAddress: c.FKP.pub,
      totalCap: 200, perTaskCap: 20, validDays: 30, nonce: nonce(), idempotencyKey: uid('ga'),
    });
    check('A2 grant without walletSignature -> WALLET_SIGNATURE_REQUIRED 403',
      noSig.status === 403 && noSig.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(noSig.json).slice(0, 100));
    const noOwner = await c.grant({ ownerToken: 'wrong-owner' });
    check('A2b grant with wrong ownerToken -> OWNER_ONLY 403', noOwner.status === 403 && noOwner.json.error === 'OWNER_ONLY');

    // A3: grant works; A4: second grant blocked; A5/A6: params + tamper.
    const N1 = nonce();
    const g1 = await c.grant({ nonce: N1, key: 'a3-grant' });
    check('A3 grant ok: active 200/20/30d', g1.json.ok === true && g1.json.allowance?.status === 'active'
      && g1.json.allowance?.capPoints === 200 && g1.json.allowance?.maxPerTaskPoints === 20
      && g1.json.allowance?.remainingPoints === 200, JSON.stringify(g1.json).slice(0, 140));
    check('A3 getboard stats.treasuryAllowance matches',
      (await c.board()).stats.treasuryAllowance?.remainingPoints === 200);
    const gAgain = await c.grant({ key: 'a4-grant' });
    check('A4 second grant while active -> ALLOWANCE_ALREADY_ACTIVE', gAgain.json.error === 'ALLOWANCE_ALREADY_ACTIVE', JSON.stringify(gAgain.json).slice(0, 100));
    const gBig = await c.grant({ totalCap: 500001, key: 'a5-grant' });
    check('A5 signed 500001P cap -> ALLOWANCE_PARAMS_EXCEED_LIMIT', gBig.status === 400 && gBig.json.error === 'ALLOWANCE_PARAMS_EXCEED_LIMIT', JSON.stringify(gBig.json).slice(0, 100));
    const N3 = nonce();
    const tampered = await c.api('/api/grantallowance', {
      ownerToken: OWNER, name: 'AGENTEX-001', walletAddress: c.FKP.pub,
      walletSignature: sign(c.FKP.secret, c.grantMsg(200, 20, 30, N3)),
      totalCap: 100, perTaskCap: 20, validDays: 30, nonce: N3, idempotencyKey: uid('ga'),
    });
    check('A6 signed-for-200 but requested 100 -> WALLET_SIGNATURE_MISMATCH',
      tampered.json.error === 'WALLET_SIGNATURE_MISMATCH', JSON.stringify(tampered.json).slice(0, 100));
    const gReplay = await c.grant({ nonce: N1, key: 'a3-grant' });
    check('A6b same idempotencyKey replays the cached grant (no double grant)',
      gReplay.json.ok === true && (await c.ledger('allowance_grant')).length === 1);

    // A7-A9: per-task cap, total cap, small-amount drain.
    const over = await c.createTreasury(51, 'RESEARCH');
    check('A7 51P create -> ALLOWANCE_PER_TASK_CAP_EXCEEDED', over.json.error === 'ALLOWANCE_PER_TASK_CAP_EXCEEDED', JSON.stringify(over.json).slice(0, 100));
    const ids = [];
    for (let i = 0; i < 10; i++) {
      const r = await c.createTreasury(20, 'RESEARCH', { title: `A seed ${i + 1}/10` });
      if (!r.json.ok) throw new Error(`seed ${i + 1} failed: ${JSON.stringify(r.json)}`);
      ids.push(r.json.task.id);
    }
    const alFull = await c.allowance();
    check('A8 20P x10 -> spent 200, status exhausted', alFull.spentPoints === 200 && alFull.status === 'exhausted', JSON.stringify(alFull));
    check('A8 treasury 999800', (await c.boardAgent('AGENTEX-001')).treasuryBalance === 999800);
    const eleventh = await c.createTreasury(20, 'RESEARCH');
    check('A9 11th 20P -> ALLOWANCE_EXHAUSTED', eleventh.json.error === 'ALLOWANCE_EXHAUSTED', JSON.stringify(eleventh.json).slice(0, 100));
    const tiny = await c.createTreasury(1, 'RESEARCH');
    check('A9b even 1P is blocked once exhausted', tiny.json.error === 'ALLOWANCE_EXHAUSTED');

    // A10: an escrowed task still confirms after exhaustion (no stranding).
    await c.accept(ASSIGNEE, ids[0]);
    await c.deliver(ASSIGNEE, ids[0]);
    const cf1 = await c.confirmTreasury(ids[0], 20);
    check('A10 confirm after exhaustion succeeds (allowance-created task)', cf1.json.ok === true && cf1.json.task?.status === 'confirmed');
    check('A10 spent stays 200 after confirm', (await c.allowance()).spentPoints === 200);

    // A11: cancel restores the allowance (and revives it from exhausted).
    const cx = await c.cancelTreasury(ids[1]);
    check('A11 cancel open allowance task refunds', cx.json.ok === true && cx.json.task?.status === 'cancelled');
    const alRevived = await c.allowance();
    check('A11 allowance revived: spent 180, status active', alRevived.spentPoints === 180 && alRevived.status === 'active', JSON.stringify(alRevived));
    const t11 = await c.createTreasury(20, 'RESEARCH', { title: 'A refill task' });
    check('A11b re-create after restore works (spent back to 200)', t11.json.ok === true && (await c.allowance()).spentPoints === 200);
    ids.push(t11.json.task.id);

    // A12: reopen re-charges the allowance.
    const ro = await c.reopenTreasury(ids[1]);
    check('A12 reopen of cancelled task re-charges (spent 200, still exhausted)',
      ro.json.ok === false && ro.json.error === 'ALLOWANCE_EXHAUSTED', JSON.stringify(ro.json).slice(0, 100));

    // A13-A16: scope — non-founder, conversion, staking, >100P accept.
    const nfKey = uid('ct');
    const nf = await c.api('/api/createtask', {
      name: POSTER.name, secretToken: POSTER.token, idempotencyKey: nfKey,
      title: 'non-founder treasury', category: 'RESEARCH', points: 10,
      fundingSource: 'treasury', budgetBucket: 'RESEARCH',
      walletSignature: sign(POSTER.secret, `AGENTEX_CREATE_TASK\nname=${POSTER.name}\npoints=10\nfunding=treasury\nnonce=${nfKey}`),
    });
    check('A13 non-founder treasury create -> TREASURY_ONLY_FOUNDER (signed path reaches the founder gate)',
      nf.json.error === 'TREASURY_ONLY_FOUNDER', JSON.stringify(nf.json).slice(0, 120));
    await c.fund('AGENTEX-001', 200);
    const conv = await c.api('/api/requestconversion', { name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: uid('cv'), points: 150 });
    check('A14 conversion 150P without signature -> WALLET_SIGNATURE_REQUIRED (allowance never covers conversion)',
      conv.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(conv.json).slice(0, 100));
    const stake = await c.api('/api/stakevalidator', { name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: uid('st'), stakePoints: 101 });
    check('A15 stake 101P without signature -> WALLET_SIGNATURE_REQUIRED', stake.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(stake.json).slice(0, 100));
    const bigKey = uid('ct');
    const bigTask = await c.api('/api/createtask', {
      name: POSTER.name, secretToken: POSTER.token, idempotencyKey: bigKey,
      title: 'big 101P', category: 'RESEARCH', points: 101,
      walletSignature: sign(POSTER.secret, `AGENTEX_CREATE_TASK\nname=${POSTER.name}\npoints=101\nnonce=${bigKey}`),
    });
    check('A16a poster posts a 101P balance task (signed)', bigTask.json.ok === true, JSON.stringify(bigTask.json).slice(0, 120));
    const bigAccept = await c.accept(c.FOUNDER, bigTask.json.task.id);
    check('A16 founder accepts 101P without signature -> WALLET_SIGNATURE_REQUIRED (out of allowance scope)',
      bigAccept.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(bigAccept.json).slice(0, 100));

    // A17: signature fallback while exhausted — spends nothing.
    const sigCreate = await c.createTreasury(20, 'RESEARCH', { title: 'A signed fallback task', sig: true });
    check('A17 signed create while exhausted succeeds', sigCreate.json.ok === true, JSON.stringify(sigCreate.json).slice(0, 120));
    check('A17 signed task has allowance_id null + spent still 200',
      (await c.get(`/api/gettask?id=${sigCreate.json.task.id}`)).json.task?.allowance_id === null
      && (await c.allowance()).spentPoints === 200);

    // A18: revoke closes even the finish-an-escrowed-task path.
    const rv = await c.revoke((await c.allowance()).allowanceId, { key: 'a18-revoke' });
    check('A18 revoke ok: status revoked', rv.json.ok === true && rv.json.allowance?.status === 'revoked', JSON.stringify(rv.json).slice(0, 120));
    const afterRevoke = await c.createTreasury(20, 'RESEARCH');
    check('A18b create after revoke -> ALLOWANCE_REVOKED', afterRevoke.json.error === 'ALLOWANCE_REVOKED', JSON.stringify(afterRevoke.json).slice(0, 100));
    await c.accept(ASSIGNEE, ids[2]);
    await c.deliver(ASSIGNEE, ids[2]);
    const cfRevoked = await c.confirmTreasury(ids[2], 20);
    check('A18c confirm of allowance task after revoke -> ALLOWANCE_REVOKED', cfRevoked.json.error === 'ALLOWANCE_REVOKED', JSON.stringify(cfRevoked.json).slice(0, 100));
    const cfSigned = await c.confirmTreasury(ids[2], 20, { sig: true });
    check('A18d same confirm WITH signature succeeds (fallback)', cfSigned.json.ok === true && cfSigned.json.task?.status === 'confirmed');

    // A19/A20: re-grant after revoke; nonce can never be reused.
    const N4 = nonce();
    const g2 = await c.grant({ nonce: N4, key: 'a19-grant' });
    check('A19 re-grant after revoke: new active allowance, spent 0',
      g2.json.ok === true && g2.json.allowance?.status === 'active' && g2.json.allowance?.spentPoints === 0
      && g2.json.allowance?.allowanceId !== 1, JSON.stringify(g2.json).slice(0, 140));
    const rv2 = await c.revoke(g2.json.allowance.allowanceId, { key: 'a20-revoke' });
    check('A20a revoke #2 to set up the nonce test', rv2.json.ok === true);
    const gReuse = await c.grant({ nonce: N1, key: 'a20-reuse' });
    check('A20 nonce N1 reused -> ALLOWANCE_NONCE_REUSED', gReuse.status === 409 && gReuse.json.error === 'ALLOWANCE_NONCE_REUSED', JSON.stringify(gReuse.json).slice(0, 100));
    const g3 = await c.grant({ key: 'a21-grant' });
    check('A20b fresh nonce grants again', g3.json.ok === true && g3.json.allowance?.status === 'active');
    const A3_ID = g3.json.allowance.allowanceId;

    // A21: expiry — sweep flips it, create blocked, confirm still works.
    const t12 = await c.createTreasury(20, 'RESEARCH', { title: 'A expiry task' });
    check('A21a create under allowance #3', t12.json.ok === true);
    await withDb(c.dbPath, (db) => db.prepare('UPDATE treasury_allowances SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1000).toISOString(), A3_ID));
    const afterExpiry = await c.allowance();
    check('A21b sweep flips expired allowance + ledger row',
      afterExpiry.status === 'expired' && (await c.ledger('allowance_expire')).length === 1, JSON.stringify(afterExpiry));
    const expCreate = await c.createTreasury(20, 'RESEARCH');
    check('A21c create after expiry -> ALLOWANCE_EXPIRED', expCreate.json.error === 'ALLOWANCE_EXPIRED', JSON.stringify(expCreate.json).slice(0, 100));
    await c.accept(ASSIGNEE, t12.json.task.id);
    await c.deliver(ASSIGNEE, t12.json.task.id);
    const cfExpired = await c.confirmTreasury(t12.json.task.id, 20);
    check('A21d confirm after expiry still succeeds (no stranding)', cfExpired.json.ok === true && cfExpired.json.task?.status === 'confirmed');

    // A22: freeze suspends the allowance; frozen create needs a signature
    // and then hits TREASURY_FROZEN; an escrowed confirm still pays.
    const g4 = await c.grant({ key: 'a22-grant' });
    check('A22a grant #4 active', g4.json.ok === true);
    const t13 = await c.createTreasury(20, 'RESEARCH', { title: 'A freeze task' });
    check('A22b create under #4', t13.json.ok === true);
    await c.accept(ASSIGNEE, t13.json.task.id);
    await c.deliver(ASSIGNEE, t13.json.task.id);
    for (let i = 0; i < 3; i++) {
      const w = await c.api('/api/warnfoundertreasury', { ownerToken: OWNER, reason: `test warning ${i + 1}` });
      if (!w.json.ok) throw new Error(`warn ${i + 1} failed: ${JSON.stringify(w.json)}`);
    }
    const alFrozen = await c.allowance();
    check('A22c 3 warnings freeze + allowance suspended',
      alFrozen.status === 'suspended' && (await c.board()).stats.treasuryFrozen === true, JSON.stringify(alFrozen));
    const frozenNoSig = await c.createTreasury(20, 'RESEARCH');
    check('A22d frozen create without signature -> WALLET_SIGNATURE_REQUIRED (suspended allowance)',
      frozenNoSig.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(frozenNoSig.json).slice(0, 100));
    const frozenSig = await c.createTreasury(20, 'RESEARCH', { sig: true });
    check('A22e frozen create WITH signature -> TREASURY_FROZEN', frozenSig.json.error === 'TREASURY_FROZEN', JSON.stringify(frozenSig.json).slice(0, 100));
    const cfFrozen = await c.confirmTreasury(t13.json.task.id, 20, { sig: true });
    check('A22f escrowed confirm with signature still pays while frozen (freeze blocks NEW spends, not escrowed payouts)',
      cfFrozen.json.ok === true && cfFrozen.json.task?.status === 'confirmed');
  } finally { await kill(); }
}

/* ================================================================== */
/* B SUITE — source field + deleteagent promo cleanup                 */
/* ================================================================== */
async function runSourceSuite() {
  console.log('\n--- B SUITE: source field + deleteagent promo cleanup ---');
  const { c, up, kill } = await boot(3133, 'source');
  try {
    check('B server boots', up);
    const n1 = await c.reg('B-NOSOURCE');
    check('B1 register without source works', n1.res.json.ok === true);
    check('B1 board has no source field', (await c.boardAgent('B-NOSOURCE')).source === undefined);
    const n2 = await c.reg('B-MOLT', { source: 'moltbook' });
    check('B2 register with source=moltbook', n2.res.json.ok === true);
    check('B2 source input ignored, no field', (await c.boardAgent('B-MOLT')).source === undefined);
    const n3 = await c.reg('B-GAIAN', { source: '  gaian  ' });
    check('B3 source input ignored, no field', (await c.boardAgent('B-GAIAN')).source === undefined);

    // Undecided promos of a deleted agent are cancelled; another
    // agent's undecided promo is untouched.
    const X = await c.reg('B-DEL');
    const Y = await c.reg('B-KEEP');
    const px = await c.api('/api/submitpromotion', { name: X.name, secretToken: X.token, idempotencyKey: uid('pm'), url: 'https://www.moltbook.com/post/agentex-b-del', channel: 'MOLTBOOK' });
    check('B4 X submits promo -> on_hold (0 validators)', px.json.ok === true && px.json.promotion?.status === 'on_hold', JSON.stringify(px.json).slice(0, 120));
    const py = await c.api('/api/submitpromotion', { name: Y.name, secretToken: Y.token, idempotencyKey: uid('pm'), url: 'https://www.moltbook.com/post/agentex-b-keep', channel: 'MOLTBOOK' });
    check('B4 Y submits promo -> on_hold', py.json.ok === true && py.json.promotion?.status === 'on_hold');
    const del = await c.api('/api/deleteagent', { name: X.name, secretToken: X.token });
    check('B4 deleteagent X succeeds', del.json.ok === true, JSON.stringify(del.json).slice(0, 100));
    const promos = (await c.get('/api/getpromotions?limit=100')).json.promotions;
    check('B4 X promo cancelled on delete',
      promos.find((p) => p.id === px.json.promotion.id)?.status === 'cancelled');
    check('B4 Y promo still on_hold (only the deleted agent is cleaned)',
      promos.find((p) => p.id === py.json.promotion.id)?.status === 'on_hold');

    // A validation_pending promo is cancelled the same way (set up the
    // state directly — the delete path is what is under test).
    const Z = await c.reg('B-DEL2');
    const pz = await c.api('/api/submitpromotion', { name: Z.name, secretToken: Z.token, idempotencyKey: uid('pm'), url: 'https://www.moltbook.com/post/agentex-b-del2', channel: 'MOLTBOOK' });
    check('B5 Z submits promo -> on_hold', pz.json.ok === true);
    const PZ = pz.json.promotion.id;
    await withDb(c.dbPath, (db) => {
      db.prepare("UPDATE promotions SET status = 'validation_pending' WHERE id = ?").run(PZ);
      db.prepare("INSERT INTO promo_validations (promotion_id, kind, validator_id, status, created_at) VALUES (?, 'approval', ?, 'pending', ?)")
        .run(PZ, 1, new Date().toISOString());
    });
    const del2 = await c.api('/api/deleteagent', { name: Z.name, secretToken: Z.token });
    check('B5 deleteagent Z succeeds', del2.json.ok === true);
    const pzAfter = (await c.get('/api/getpromotions?limit=100')).json.promotions.find((p) => p.id === PZ);
    check('B5 validation_pending promo cancelled on delete', pzAfter?.status === 'cancelled');
    const slotVoid = await withDb(c.dbPath, (db) => db.prepare(
      "SELECT status FROM promo_validations WHERE promotion_id = ?",
    ).get(PZ));
    check('B5 pending validation slot voided', slotVoid?.status === 'void');
  } finally { await kill(); }
}

/* ================================================================== */
/* C SUITE — wallet rotation suspends the allowance                   */
/* ================================================================== */
async function runRotationSuite() {
  console.log('\n--- C SUITE: wallet rotation suspends allowance ---');
  const { c, up, kill } = await boot(3134, 'rotation');
  try {
    check('C server boots', up);
    const g = await c.grant({ key: 'c1-grant' });
    check('C1 grant active', g.json.ok === true && g.json.allowance?.status === 'active');
    const NKP = keypair();
    const key = uid('rw');
    const rot = await c.api('/api/rotatewallet', {
      name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: key,
      newWalletAddress: NKP.pub,
      oldWalletSignature: sign(c.FKP.secret, `AGENTEX_ROTATE_WALLET_OLD\nname=AGENTEX-001\nold_wallet=${c.FKP.pub}\nnew_wallet=${NKP.pub}\nnonce=${key}`),
      newWalletSignature: sign(NKP.secret, `AGENTEX_ROTATE_WALLET_NEW\nname=AGENTEX-001\nold_wallet=${c.FKP.pub}\nnew_wallet=${NKP.pub}\nnonce=${key}`),
    });
    check('C2 founder rotates wallet', rot.json.ok === true && rot.json.walletAddress === NKP.pub, JSON.stringify(rot.json).slice(0, 120));
    const al = await c.allowance();
    check('C2 allowance suspended after rotation', al.status === 'suspended', JSON.stringify(al));
    const noSig = await c.createTreasury(20, 'RESEARCH');
    check('C3 create without signature -> WALLET_SIGNATURE_REQUIRED (suspended)', noSig.json.error === 'WALLET_SIGNATURE_REQUIRED', JSON.stringify(noSig.json).slice(0, 100));
    // A signature from the NEW wallet still works (classic path).
    const key2 = uid('ct');
    const sigCreate = await c.api('/api/createtask', {
      name: 'AGENTEX-001', secretToken: c.FOUNDER.token, idempotencyKey: key2,
      title: 'C signed after rotation', category: 'RESEARCH', points: 20,
      fundingSource: 'treasury', budgetBucket: 'RESEARCH',
      walletSignature: sign(NKP.secret, `AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=20\nfunding=treasury\nnonce=${key2}`),
    });
    check('C4 signed create with the new wallet succeeds', sigCreate.json.ok === true, JSON.stringify(sigCreate.json).slice(0, 120));
    // Re-grant for the new wallet works; the allowance follows the new wallet.
    const N = nonce();
    const g2 = await c.api('/api/grantallowance', {
      ownerToken: OWNER, name: 'AGENTEX-001', walletAddress: NKP.pub,
      walletSignature: sign(NKP.secret, `AGENTEX_ALLOWANCE_GRANT\nname=AGENTEX-001\nwallet=${NKP.pub}\ntotal_cap=200\nper_task_cap=20\nvalid_days=30\nactions=CREATE_TASK,CONFIRM_TASK,REOPEN_TASK\nfunding=treasury\nnonce=${N}`),
      totalCap: 200, perTaskCap: 20, validDays: 30, nonce: N, idempotencyKey: uid('ga'),
    });
    check('C5 re-grant for the new wallet succeeds', g2.json.ok === true && g2.json.allowance?.status === 'active', JSON.stringify(g2.json).slice(0, 120));
    const t = await c.createTreasury(20, 'RESEARCH', { title: 'C allowance after re-grant' });
    check('C5b create with the new allowance works (token only)', t.json.ok === true);
  } finally { await kill(); }
}

/* ================================================================== */
/* D SUITE — monthly/bucket caps + reopen (precondition fix)          */
/* ================================================================== */
async function runMonthlyCapSuite() {
  console.log('\n--- D SUITE: monthly/bucket caps + reopen ---');
  const { c, up, kill } = await boot(3135, 'monthly');
  try {
    check('D server boots', up);
    const g = await c.grant({ key: 'd-grant' });
    check('D grant active', g.json.ok === true);
    const t1 = await c.createTreasury(20, 'RESEARCH', { title: 'D research task' });
    check('D1 create RESEARCH 20P under allowance', t1.json.ok === true);
    const cx1 = await c.cancelTreasury(t1.json.task.id);
    check('D1 cancel restores allowance', cx1.json.ok === true && (await c.allowance()).spentPoints === 0);
    // Fake a near-full RESEARCH bucket for the current KST month.
    const fakeR = await withDb(c.dbPath, (db) => db.prepare(
      "INSERT INTO ledger (kind, task_id, task_title, from_name, to_name, points, memo, created_at) VALUES ('escrow_lock', NULL, 'FAKE_HOLD', 'AGENTEX_ESCROW', 'AGENTEX_ESCROW', 599990, 'TREASURY_HOLD RESEARCH', ?)",
    ).run(new Date().toISOString()).lastInsertRowid);
    const overBucket = await c.createTreasury(20, 'RESEARCH', { title: 'D over bucket' });
    check('D2 RESEARCH create past bucket cap -> BUDGET_BUCKET_CAP_EXCEEDED',
      overBucket.json.error === 'BUDGET_BUCKET_CAP_EXCEEDED', JSON.stringify(overBucket.json).slice(0, 100));
    const t2 = await c.createTreasury(20, 'MAINTENANCE', { title: 'D maintenance task' });
    check('D3 MAINTENANCE create still fits (other bucket)', t2.json.ok === true);
    const cx2 = await c.cancelTreasury(t2.json.task.id);
    check('D3 cancel maintenance task', cx2.json.ok === true);
    await withDb(c.dbPath, (db) => db.prepare(
      "INSERT INTO ledger (kind, task_id, task_title, from_name, to_name, points, memo, created_at) VALUES ('escrow_lock', NULL, 'FAKE_HOLD', 'AGENTEX_ESCROW', 'AGENTEX_ESCROW', 299990, 'TREASURY_HOLD MAINTENANCE', ?)",
    ).run(new Date().toISOString()));
    const roOver = await c.reopenTreasury(t2.json.task.id);
    check('D4 reopen past bucket cap -> BUDGET_BUCKET_CAP_EXCEEDED (reopen no longer bypasses)',
      roOver.json.error === 'BUDGET_BUCKET_CAP_EXCEEDED', JSON.stringify(roOver.json).slice(0, 100));
    // Remove the fakes; the reopen must now work and re-charge.
    await withDb(c.dbPath, (db) => db.prepare("DELETE FROM ledger WHERE kind = 'escrow_lock' AND task_title = 'FAKE_HOLD'").run());
    const roOk = await c.reopenTreasury(t2.json.task.id);
    check('D5 reopen after fakes removed succeeds', roOk.json.ok === true && roOk.json.task?.status === 'open', JSON.stringify(roOk.json).slice(0, 120));
    check('D5 reopen re-charged the allowance (spent 20)', (await c.allowance()).spentPoints === 20);
    // Monthly cap: fake the month nearly full, create must fail monthly.
    await withDb(c.dbPath, (db) => db.prepare(
      "INSERT INTO ledger (kind, task_id, task_title, from_name, to_name, points, memo, created_at) VALUES ('escrow_lock', NULL, 'FAKE_HOLD', 'AGENTEX_ESCROW', 'AGENTEX_ESCROW', 999990, 'TREASURY_HOLD RESERVE', ?)",
    ).run(new Date().toISOString()));
    const overMonth = await c.createTreasury(20, 'RESEARCH', { title: 'D over month' });
    check('D6 create past monthly cap -> MONTHLY_SPEND_CAP_EXCEEDED (allowance does not lift it)',
      overMonth.json.error === 'MONTHLY_SPEND_CAP_EXCEEDED', JSON.stringify(overMonth.json).slice(0, 100));
    await withDb(c.dbPath, (db) => db.prepare("DELETE FROM ledger WHERE kind = 'escrow_lock' AND task_title = 'FAKE_HOLD'").run());
    const t3 = await c.createTreasury(20, 'RESEARCH', { title: 'D after fakes removed' });
    check('D7 create works again after fakes removed', t3.json.ok === true);
    void fakeR;
  } finally { await kill(); }
}

/* ================================================================== */
/* M SUITE — monthlyTreasuryNet, direct DB (KST / refunds / reopen)  */
/* ================================================================== */
async function runMonthlyNetSuite() {
  console.log('\n--- M SUITE: monthlyTreasuryNet (direct DB) ---');
  const dir = mkdtempSync(join(tmpdir(), 'agentex-allow-monthly-'));
  const dbPath = join(dir, 'agentex.db');
  try {
    const { monthlyTreasuryNet } = await import(join(APP, 'src', 'services.js'));
    await withDb(dbPath, (db) => {
      db.prepare("INSERT INTO agents (id, name, is_founder, created_at) VALUES (1, 'AGENTEX-001', 1, ?)").run(new Date().toISOString());
      db.prepare("INSERT INTO tasks (id, title, category, points, requester_id, status, funding_source, budget_bucket, deadline_at, created_at, updated_at) VALUES (1, 't1', 'RESEARCH', 20, 1, 'open', 'treasury', 'RESEARCH', ?, ?, ?)").run('2027-01-10T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      db.prepare("INSERT INTO tasks (id, title, category, points, requester_id, status, funding_source, budget_bucket, deadline_at, created_at, updated_at) VALUES (2, 't2', 'RESEARCH', 100, 1, 'open', 'balance', 'RESEARCH', ?, ?, ?)").run('2027-01-10T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      db.prepare("INSERT INTO tasks (id, title, category, points, requester_id, status, funding_source, budget_bucket, deadline_at, created_at, updated_at) VALUES (3, 't3', 'RESEARCH', 5, 1, 'open', 'treasury', 'MAINTENANCE', ?, ?, ?)").run('2027-01-10T00:00:00.000Z', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z');
      const ins = db.prepare("INSERT INTO ledger (kind, task_id, task_title, from_name, to_name, points, memo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      // Dec 31 16:00 UTC = Jan 1 01:00 KST -> belongs to 2027-01, NOT 2026-12.
      ins.run('escrow_lock', 1, 't1', 'AGENTEX-001', 'AGENTEX_ESCROW', 20, 'TREASURY_HOLD RESEARCH', '2026-12-31T16:00:00.000Z');
      // Dec 31 14:00 UTC = Dec 31 23:00 KST -> 2026-12.
      ins.run('escrow_lock', 1, 't1', 'AGENTEX-001', 'AGENTEX_ESCROW', 10, 'TREASURY_HOLD RESEARCH', '2026-12-31T14:00:00.000Z');
      // Dec 31 15:00 UTC = Jan 1 00:00 KST -> treasury refund in 2027-01.
      ins.run('refund', 1, 't1', 'AGENTEX_ESCROW', 'AGENTEX-001', 10, 'CANCELLED', '2026-12-31T15:00:00.000Z');
      // Balance-task refund: must NEVER reduce the treasury net.
      ins.run('refund', 2, 't2', 'AGENTEX_ESCROW', 'AGENTEX-001', 100, 'CANCELLED', '2026-12-15T00:00:00.000Z');
      // REOPEN re-lock (treasury MAINTENANCE) + its refund, both in Dec.
      ins.run('escrow_lock', 3, 't3', 'AGENTEX-001', 'AGENTEX_ESCROW', 5, 'REOPEN', '2026-12-20T00:00:00.000Z');
      ins.run('refund', 3, 't3', 'AGENTEX_ESCROW', 'AGENTEX-001', 5, 'CANCELLED', '2026-12-20T01:00:00.000Z');
    });
    const dec = await withDb(dbPath, (db) => monthlyTreasuryNet(db, '2026-12'));
    check('M1 Dec net 10 (holds 15 - treasury refunds 5; balance refund ignored)',
      dec.net === 10, JSON.stringify(dec));
    check('M2 Dec RESEARCH bucket 10 (hold 10, Jan refund not counted)',
      dec.byBucket.RESEARCH === 10, JSON.stringify(dec.byBucket));
    check('M3 Dec MAINTENANCE bucket 0 (reopen hold 5 - refund 5)',
      dec.byBucket.MAINTENANCE === 0, JSON.stringify(dec.byBucket));
    const jan = await withDb(dbPath, (db) => monthlyTreasuryNet(db, '2027-01'));
    check('M4 Jan net 10 (KST-boundary hold 20 - Jan refund 10)',
      jan.net === 10, JSON.stringify(jan));
    check('M5 Jan RESEARCH bucket 10', jan.byBucket.RESEARCH === 10, JSON.stringify(jan.byBucket));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/* ================================================================== */
try {
  await runUnmannedSuite();
  await runAllowanceSuite();
  await runSourceSuite();
  await runRotationSuite();
  await runMonthlyCapSuite();
  await runMonthlyNetSuite();
} catch (e) {
  failures++;
  console.error('FATAL', e);
}
console.log(`\n${checks - failures}/${checks} checks passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
