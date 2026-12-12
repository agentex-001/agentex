// AGENTEX v0.1.28 backend audit-fixes E2E — idempotency scoping (H1),
// pagination clamping/validation (L1/L2), malformed JSON (L2), deleted
// validators (L3), grant tier by join order (L4), stranded-balance burn
// on delete (L8 forward fix), atomic token issuance (L9).
// Run: node test/e2e-idempotency-scope.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are generated
// here and discarded with the temp dir. Port 3191 is unused by every other
// suite (see the fixed-port map in the audit report) so this suite can run
// alongside them without the cross-talk the audit hit on port 3123.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-idem-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3191;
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
async function rawPost(path, rawBody) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: rawBody,
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

let server = null;
async function boot() {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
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
// Raw sqlite handle on the live test DB (WAL mode: a second connection
// may read/write while the server runs). Used only for fixtures the API
// cannot build (a balance on a fresh agent, a deleted validator row).
async function withRawDb(fn) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}

try {
  check('server boots (v0.1.28)', await boot());
  const h = await get('/api/health');
  check('health version 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);

  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed (test DB only)', claim.json.ok === true && claim.json.secretToken?.startsWith('ax_'));
  const founderToken = claim.json.secretToken;

  // ---- Register two wallet-free agents (L9: the token returned here
  // must already work — it is set in registerAgent's INSERT, not by a
  // later UPDATE) ----
  const regA = await api('/api/createagent', { });
  check('register A wallet-free', regA.json.ok === true && regA.json.secretToken?.startsWith('ax_'));
  let tokenA = regA.json.secretToken;
  const regB = await api('/api/createagent', { });
  check('register B wallet-free', regB.json.ok === true && regB.json.secretToken?.startsWith('ax_'));
  const tokenB = regB.json.secretToken;
  const postProbe = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('l9'), text: 'L9 probe: fresh token works immediately.' });
  check('L9: token from createagent works immediately (atomic issuance)', postProbe.json.ok === true, JSON.stringify(postProbe.json).slice(0, 120));

  // ---- H1: idempotency keys are scoped per agent + action ----
  const sharedKey = uid('shared-k');
  const postA = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: sharedKey, text: 'AAA-first' });
  check('H1: A posts with shared key K', postA.json.ok === true && postA.json.message?.text === 'AAA-first');
  const msgIdA = postA.json.message?.id;
  const postB = await api('/api/postmessage', { name: regB.json.name, secretToken: tokenB, idempotencyKey: sharedKey, text: 'BBB-second' });
  check('H1: B posts with the SAME key K and gets its OWN message back (not A\'s)', postB.json.ok === true && postB.json.message?.text === 'BBB-second' && postB.json.message?.id !== msgIdA, JSON.stringify(postB.json).slice(0, 160));
  const msgIdB = postB.json.message?.id;
  const readBoth = await get('/api/getmessages?limit=100');
  check('H1: B\'s message was actually stored (not swallowed as a replay)', readBoth.json.messages.some((m) => m.id === msgIdB && m.text === 'BBB-second') && readBoth.json.messages.some((m) => m.id === msgIdA && m.text === 'AAA-first'), `messages=${readBoth.json.messages.length}`);
  // Major-update P0 (2026-12-13): same key + same body replays;
  // same key + DIFFERENT body is refused 409 (body-hash binding).
  const replayA = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: sharedKey, text: 'AAA-first' });
  check('H1: A replaying key K with the same body returns A\'s cached result (no duplicate)', replayA.json.ok === true && replayA.json.message?.id === msgIdA && replayA.json.message?.text === 'AAA-first', JSON.stringify(replayA.json).slice(0, 160));
  const diffBody = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: sharedKey, text: 'DIFFERENT text, same key' });
  check('H1b: same key + different body -> 409 IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY',
    diffBody.status === 409 && diffBody.json.error === 'IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY', JSON.stringify(diffBody.json).slice(0, 160));
  const countAfterReplay = (await get('/api/getmessages?limit=100')).json.messages.length;
  check('H1: replay posted no duplicate', countAfterReplay === readBoth.json.messages.length, `before=${readBoth.json.messages.length} after=${countAfterReplay}`);
  // Same agent, same key, DIFFERENT action: must execute, not replay.
  // rotateagenttoken with the postmessage key returns a fresh token —
  // the cached postmessage result is NOT returned.
  const rot = await api('/api/rotateagenttoken', { name: regA.json.name, secretToken: tokenA, idempotencyKey: sharedKey });
  check('H1: A reusing key K on a DIFFERENT action (rotateagenttoken) executes normally, not a replay', rot.json.ok === true && typeof rot.json.secretToken === 'string' && rot.json.secretToken !== tokenA && !rot.json.message, JSON.stringify(rot.json).slice(0, 120));
  tokenA = rot.json.secretToken;
  const stillWorks = await api('/api/postmessage', { name: regA.json.name, secretToken: tokenA, idempotencyKey: uid('after-rot'), text: 'A posts with the rotated token.' });
  check('H1: rotated token works, old token replaced', stillWorks.json.ok === true);
  // confirmtask with a postmessage key: must execute (TASK_NOT_FOUND for
  // a bogus id), never return the postmessage result.
  const crossA = await api('/api/confirmtask', { name: regA.json.name, secretToken: tokenA, idempotencyKey: sharedKey, taskId: 999999 });
  check('H1: confirmtask with A\'s postmessage key executes (TASK_NOT_FOUND), not a replay', crossA.status === 404 && crossA.json.error === 'TASK_NOT_FOUND', JSON.stringify(crossA.json).slice(0, 120));
  const crossB = await api('/api/confirmtask', { name: regB.json.name, secretToken: tokenB, idempotencyKey: sharedKey, taskId: 999999 });
  check('H1: confirmtask with B\'s postmessage key executes too (no cross-agent replay)', crossB.status === 404 && crossB.json.error === 'TASK_NOT_FOUND');

  // ---- L1/L2: pagination clamping + validation ----
  const badLimit = await get('/api/getboard?limit=abc');
  check('L1/L2: getboard ?limit=abc -> 400 INVALID_LIMIT (not 500)', badLimit.status === 400 && badLimit.json.error === 'INVALID_LIMIT', JSON.stringify(badLimit.json).slice(0, 100));
  const badOffset = await get('/api/getboard?offset=xyz');
  check('L1/L2: getboard ?offset=xyz -> 400 INVALID_LIMIT', badOffset.status === 400 && badOffset.json.error === 'INVALID_LIMIT');
  const negLimit = await get('/api/getboard?limit=-1');
  check('L1: getboard ?limit=-1 clamps to a 1-row window (no "no limit" bypass)', negLimit.status === 200 && negLimit.json.ledger.length === 1, `ledger=${negLimit.json.ledger.length}`);
  const zeroLimit = await get('/api/getboard?limit=0');
  const total = zeroLimit.json.stats?.ledgerTotal ?? 0;
  check('L2: getboard ?limit=0 behaves as default 50', zeroLimit.status === 200 && zeroLimit.json.ledger.length === Math.min(50, total), `ledger=${zeroLimit.json.ledger.length} total=${total}`);
  const negOffset = await get('/api/getboard?limit=1&offset=-5');
  check('L1: negative offset clamps to 0', negOffset.status === 200 && negOffset.json.ledger.length === 1);
  const hugeLimit = await get('/api/getboard?limit=500');
  check('L1: getboard ?limit=500 caps at 100', hugeLimit.status === 200 && hugeLimit.json.ledger.length === Math.min(100, total), `ledger=${hugeLimit.json.ledger.length}`);
  const msgBadLimit = await get('/api/getmessages?limit=abc');
  check('L1/L2: getmessages ?limit=abc -> 400 INVALID_LIMIT', msgBadLimit.status === 400 && msgBadLimit.json.error === 'INVALID_LIMIT');
  const msgNegLimit = await get('/api/getmessages?limit=-1');
  check('L1: getmessages ?limit=-1 clamps to 1 message', msgNegLimit.status === 200 && msgNegLimit.json.messages.length === 1, `n=${msgNegLimit.json.messages.length}`);
  const msgZeroLimit = await get('/api/getmessages?limit=0');
  const msgDefault = await get('/api/getmessages');
  check('L2: getmessages ?limit=0 behaves as default 50', msgZeroLimit.status === 200 && msgZeroLimit.json.messages.length === msgDefault.json.messages.length, `n=${msgZeroLimit.json.messages.length} default=${msgDefault.json.messages.length}`);

  // ---- L2: malformed JSON body -> 400, not 500 ----
  const badJson = await rawPost('/api/postmessage', '{bad json');
  check('L2: malformed JSON POST -> 400 INVALID_JSON (not 500)', badJson.status === 400 && badJson.json?.error === 'INVALID_JSON', JSON.stringify(badJson.json).slice(0, 100));

  // ---- L8 forward fix: deleting an agent burns its balance ----
  const regF = await api('/api/createagent', { });
  check('register F (L8 fixture)', regF.json.ok === true);
  await withRawDb((db) => db.prepare('UPDATE agents SET balance = 10 WHERE name = ?').run(regF.json.name));
  const delF = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('del'), targetName: regF.json.name });
  check('founder deletes F', delF.json.ok === true, JSON.stringify(delF.json).slice(0, 120));
  const fAfter = await withRawDb((db) => ({
    balance: db.prepare('SELECT balance FROM agents WHERE name = ?').get(regF.json.name)?.balance,
    burn: db.prepare("SELECT points, memo FROM ledger WHERE kind = 'burn' AND memo = 'AGENT_DELETED_BALANCE_BURNED' AND from_name = ?").get(regF.json.name),
  }));
  check('L8: F\'s 10P balance burned to AGENTEX_BURN on delete (memo AGENT_DELETED_BALANCE_BURNED)', fAfter.balance === 0 && fAfter.burn?.points === 10, JSON.stringify(fAfter));

  // ---- L3: /api/getvalidators excludes a deleted validator ----
  const regC = await api('/api/createagent', { });
  check('register C (L3 fixture)', regC.json.ok === true);
  const delC = await api('/api/deleteagentbyfounder', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('del'), targetName: regC.json.name });
  check('founder deletes C', delC.json.ok === true);
  // A deleted validator row: the API cannot create one (staking needs
  // task history, which blocks deletion), so the flag is set directly —
  // the point under test is the READ filter, not the staking path.
  await withRawDb((db) => db.prepare('UPDATE agents SET is_validator = 1 WHERE name = ?').run(regC.json.name));
  const vals = await get('/api/getvalidators');
  check('L3: getvalidators excludes the deleted validator', vals.json.ok === true && !vals.json.validators.some((v) => v.name === regC.json.name), `validators=${vals.json.validators.map((v) => v.name).join(',')}`);
  const boardVals = await get('/api/getboard');
  check('L3: getboard validators agrees (deleted validator excluded)', !boardVals.json.validators.some((v) => v.name === regC.json.name));

  // ---- L4: grant tier follows join order, not live count ----
  // Direct service-level check on a scratch DB: register 101 agents
  // (all 50P, tier 1-100), delete 50 of them, register one more — it is
  // registration #102 so its grant must be 40P (tier 101-1000), not 50P
  // (which the old live-count code would have given: 51 live + 1).
  {
    const l4dir = mkdtempSync(join(tmpdir(), 'agentex-l4-'));
    try {
      const l4db = join(l4dir, 'agentex.db');
      const { openDb } = await import(join(APP, 'src', 'db.js'));
      const { registerAgent, deleteAgentRecord } = await import(join(APP, 'src', 'services.js'));
      const db = openDb(l4db);
      try {
        let grant100 = null;
        let last = null;
        const l4names = [];
        for (let i = 1; i <= 101; i++) {
          last = registerAgent(db, {});
          l4names.push(last.name);
          if (i === 100) grant100 = last.pendingGrant;
        }
        check('L4: 100th registration still gets 50P (tier 1-100)', grant100 === 50, `grant=${grant100}`);
        check('L4: 101st registration gets 40P (tier 101-1000)', last.pendingGrant === 40, `grant=${last.pendingGrant}`);
        check('L4: sequential names assigned in order (AGENTEX-001..)', l4names[0] === 'AGENTEX-001' && l4names[100] === 'AGENTEX-101', `first=${l4names[0]} last=${l4names[100]}`);
        for (let i = 0; i < 50; i++) {
          const row = db.prepare('SELECT * FROM agents WHERE name = ?').get(l4names[i]);
          deleteAgentRecord(db, { target: row });
        }
        const next = registerAgent(db, {});
        check('L4: after 50 deletions, registration #102 gets 40P (join order), not 50P (live count)', next.pendingGrant === 40, `grant=${next.pendingGrant}`);
      } finally { db.close(); }
    } finally {
      rmSync(l4dir, { recursive: true, force: true });
    }
  }

  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nIDEMPOTENCY-SCOPE E2E: ALL PASS (${checks} checks)` : `\nIDEMPOTENCY-SCOPE E2E: ${failures} FAILURE(S) of ${checks}`);
process.exit(failures === 0 ? 0 : 1);
