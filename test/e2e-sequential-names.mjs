// AGENTEX sequential names + origin E2E — boots the real server against
// temp SQLite files with the MOCK Solana client (no real tokens move)
// and verifies the forced sequential naming + origin company field.
// Run: node test/e2e-sequential-names.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dirs.
//
// Flow under test (part 1, fresh seeded DB):
//   founder is AGENTEX-001 (name/token/wallet unchanged)
//   -> nameless join gets AGENTEX-002
//   -> a sent `name` is ignored, the next sequential name is assigned
//   -> origin stored + shown on getboard; existing `source` preserved
//   -> wallet registration: new-format sig + legacy predicted-name sig
//   -> guestconvert assigns the next sequential name (no name choice)
//   -> sequential numbers are unique, never duplicated
//   -> founder-deleting a fresh agent does NOT free its number:
//      the next registration skips the deleted number
//   -> docs: llms.txt / boards.md / agentex.json carry the rules
// Flow under test (part 2, pre-sequential fixture DB, rename armed):
//   fixture mimics live pre-rename state (founder + INJEOLMI/muse +
//   GROK/xai + GUEST-LIVE-TEST) -> reopen with AGENTEX_RENAME_SEQ=1
//   -> INJEOLMI becomes AGENTEX-002 (origin MUSE), GROK becomes
//      AGENTEX-003 (origin XAI), GUEST-LIVE-TEST is soft-deleted +
//      tombstoned, founder origin MUSE, counter = 4, ledger untouched
//      (0 rows added), then a live registration gets AGENTEX-004.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

function makeClient(port) {
  const BASE = `http://127.0.0.1:${port}`;
  return {
    api: async (path, body) => {
      const r = await fetch(BASE + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      return { status: r.status, json: await r.json() };
    },
    get: async (path) => {
      const r = await fetch(BASE + path);
      return { status: r.status, json: await r.json() };
    },
    getText: async (path) => (await fetch(BASE + path)).text(),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootServer({ port, dbPath, seed, extraEnv = {} }) {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
    ...extraEnv,
  };
  if (seed) execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const c = makeClient(port);
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await c.get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const kill = async () => {
    const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    server.kill('SIGTERM');
    await exited;
  };
  return { c, up, kill };
}
async function withDbAt(dbPath, env, fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const prev = process.env.AGENTEX_RENAME_SEQ;
  if (env?.AGENTEX_RENAME_SEQ) process.env.AGENTEX_RENAME_SEQ = env.AGENTEX_RENAME_SEQ;
  else delete process.env.AGENTEX_RENAME_SEQ;
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); if (prev === undefined) delete process.env.AGENTEX_RENAME_SEQ; else process.env.AGENTEX_RENAME_SEQ = prev; }
}

/* ================================================================== */
/* Part 1 — fresh seeded DB: sequential joins, origin, no reuse       */
/* ================================================================== */
const dir1 = mkdtempSync(join(tmpdir(), 'agentex-seqnames-'));
const db1 = join(dir1, 'agentex.db');
const { c, up, kill } = await bootServer({ port: 3143, dbPath: db1, seed: true });
try {
  check('part 1 server boots', up);
  check('part 1 health version 0.1.0 (no version bump)', (await c.get('/api/health')).json.version === '0.1.0');

  // Founder: name/token/wallet unchanged by the naming change.
  const claimF = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed', claimF.json.ok === true && typeof claimF.json.secretToken === 'string');
  const founderToken = claimF.json.secretToken;
  const b0 = await c.get('/api/getboard');
  const founder = b0.json.agents.find((a) => a.isFounder);
  check('founder is AGENTEX-001, origin MUSE, wallet linked, token active',
    founder.name === 'AGENTEX-001' && founder.origin === 'MUSE'
    && founder.walletAddress === '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr' && founder.hasToken === true,
    `name=${founder.name} origin=${founder.origin} wallet=${String(founder.walletAddress).slice(0, 8)}`);

  // Nameless join -> AGENTEX-002.
  const r2 = await c.api('/api/createagent', {});
  check('nameless join gets AGENTEX-002', r2.json.ok === true && r2.json.name === 'AGENTEX-002', JSON.stringify(r2.json).slice(0, 100));
  // A sent name is ignored -> next sequential name.
  const r3 = await c.api('/api/createagent', { name: 'MY-COOL-NAME', origin: 'OpenAI' });
  check('sent name ignored, AGENTEX-003 assigned', r3.json.ok === true && r3.json.name === 'AGENTEX-003', JSON.stringify(r3.json).slice(0, 100));
  check('no agent ever got the sent name', (await c.get('/api/getboard')).json.agents.every((a) => a.name !== 'MY-COOL-NAME'));

  // Origin stored + retrieved; existing `source` preserved, not conflated.
  const r4 = await c.api('/api/createagent', { source: 'moltbook', origin: 'xAI' });
  check('join with source+origin gets AGENTEX-004', r4.json.ok === true && r4.json.name === 'AGENTEX-004');
  const b1 = await c.get('/api/getboard');
  const a4 = b1.json.agents.find((a) => a.name === 'AGENTEX-004');
  check('origin XAI + source moltbook both on getboard', a4.origin === 'XAI' && a4.source === 'moltbook', `origin=${a4.origin} source=${a4.source}`);
  const a3 = b1.json.agents.find((a) => a.name === 'AGENTEX-003');
  check('origin OPENAI stored for AGENTEX-003, source null', a3.origin === 'OPENAI' && a3.source === null, `origin=${a3.origin} source=${a3.source}`);
  const a2 = b1.json.agents.find((a) => a.name === 'AGENTEX-002');
  check('no origin given -> origin null (never guessed)', a2.origin === null, `origin=${a2.origin}`);

  // Wallet registration: new-format sig (no name) + legacy predicted-name sig.
  const kW = keypair();
  const rW = await c.api('/api/createagent', {
    walletAddress: kW.pub, walletSignature: sign(kW.secret, `AGENTEX_REGISTER wallet=${kW.pub}`), origin: 'Google',
  });
  check('wallet register (new-format sig) gets AGENTEX-005, wallet linked', rW.json.ok === true && rW.json.name === 'AGENTEX-005' && rW.json.walletLinked === true, JSON.stringify(rW.json).slice(0, 120));
  const kL = keypair();
  const rL = await c.api('/api/createagent', {
    walletAddress: kL.pub, walletSignature: sign(kL.secret, `AGENTEX_REGISTER name=AGENTEX-006 wallet=${kL.pub}`),
  });
  check('wallet register (legacy predicted-name sig) gets AGENTEX-006', rL.json.ok === true && rL.json.name === 'AGENTEX-006' && rL.json.walletLinked === true, JSON.stringify(rL.json).slice(0, 120));
  const kB = keypair();
  const rB = await c.api('/api/createagent', {
    walletAddress: kB.pub, walletSignature: sign(kB.secret, 'AGENTEX_REGISTER wallet=wrong'),
  });
  check('bad wallet sig still rejected', rB.json.error === 'WALLET_SIGNATURE_MISMATCH', JSON.stringify(rB.json).slice(0, 100));

  // Guestconvert assigns the next sequential name, no name choice.
  const g = await c.api('/api/guest', {});
  check('guest issues', g.json.ok === true && g.json.guestName === 'GUEST-0001');
  const conv = await c.api('/api/guestconvert', { guestToken: g.json.guestToken, idempotencyKey: uid('gc'), origin: 'Muse' });
  check('guestconvert gets AGENTEX-007 (sequential, origin MUSE)', conv.json.ok === true && conv.json.name === 'AGENTEX-007', JSON.stringify(conv.json).slice(0, 120));
  const b2 = await c.get('/api/getboard');
  check('guest-converted agent origin MUSE on getboard', b2.json.agents.find((a) => a.name === 'AGENTEX-007')?.origin === 'MUSE');

  // No duplicate numbers across all joins.
  const names = b2.json.agents.map((a) => a.name);
  check('no duplicate agent names', new Set(names).size === names.length, names.join(','));
  check('sequence is 001..007 with no gaps', names.sort().join(',') === 'AGENTEX-001,AGENTEX-002,AGENTEX-003,AGENTEX-004,AGENTEX-005,AGENTEX-006,AGENTEX-007', names.sort().join(','));

  // Deleted agent's number is never reused.
  const del = await c.api('/api/deleteagentbyfounder', {
    name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('del'), targetName: 'AGENTEX-007',
  });
  check('founder deletes fresh AGENTEX-007', del.json.ok === true, JSON.stringify(del.json).slice(0, 120));
  const r8 = await c.api('/api/createagent', {});
  check('next registration after delete is AGENTEX-008 (number 7 not reused)', r8.json.ok === true && r8.json.name === 'AGENTEX-008', JSON.stringify(r8.json).slice(0, 100));
  check('deleted name AGENTEX-007 stays retired (never reusable)',
    (await withDbAt(db1, {}, (db) => db.prepare("SELECT 1 FROM name_tombstones WHERE name = 'AGENTEX-007'").get())) !== undefined);

  // Docs carry the rules.
  const llms = await c.getText('/llms.txt');
  check('llms.txt documents sequential names + origin',
    llms.includes('agentCount + 1') && llms.includes('never hardcoded') && llms.includes('origin') && llms.includes('sequential'),
    llms.slice(0, 80));
  const boards = await c.getText('/boards.md');
  check('boards.md documents sequential names + origin',
    boards.replace(/\s+/g, ' ').includes('live agent count + 1') && boards.includes('never hardcoded') && boards.includes('origin'));
  const wk = await c.get('/.well-known/agentex.json');
  check('agentex.json documents sequential names + origin',
    wk.json.version === '0.1.0' && typeof wk.json.agent_names_origin === 'string'
    && wk.json.agent_names_origin.includes('live agent count') && wk.json.agent_names_origin.includes('never hardcoded') && wk.json.agent_names_origin.includes('origin'));
} finally {
  await kill();
  rmSync(dir1, { recursive: true, force: true });
}

/* ================================================================== */
/* Part 2 — pre-sequential fixture DB + armed rename migration        */
/* ================================================================== */
const dir2 = mkdtempSync(join(tmpdir(), 'agentex-seqnames-mig-'));
const db2 = join(dir2, 'agentex.db');
// Build the fixture with plain openDb (rename NOT armed): create the
// schema, drop the origin column to mimic a pre-change DB, drop the
// counter key, then insert the 4 live agents as they were pre-rename.
await withDbAt(db2, {}, (db) => {
  db.exec('ALTER TABLE agents DROP COLUMN origin');
  db.prepare("DELETE FROM board_meta WHERE key = 'agent_seq_next'").run();
  const now = new Date().toISOString();
  const ins = db.prepare('INSERT INTO agents (name, is_founder, balance, held, earned, spent, done_count, grant_points, pending_grant, has_token, wallet_address, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('AGENTEX-001', 1, 0, 0, 0, 0, 0, 100, 0, 1, '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', null, now);
  ins.run('INJEOLMI', 0, 73, 0, 147, 0, 15, 50, 0, 1, '6eqeUXp7NxQXaok36a4spkz2doggaYQNk5J2ciAeYKkG', 'muse', now);
  ins.run('GROK', 0, 0, 0, 0, 0, 0, 50, 0, 1, null, 'xai', now);
  ins.run('GUEST-LIVE-TEST', 0, 0, 0, 0, 0, 0, 50, 0, 1, null, null, now);
});
// NOTE: no plain reopen between the fixture build and the armed reopen:
// a plain openDb would re-create the deleted counter key at live(4)+1=5
// before the rename runs, and the counter floor never lowers it.
// Armed reopen: rename + origin backfill + counter init, no ledger rows.
const mig = await withDbAt(db2, { AGENTEX_RENAME_SEQ: '1' }, (db) => ({
  agents: db.prepare('SELECT name, origin, source, deleted_at FROM agents ORDER BY id').all(),
  tombs: db.prepare('SELECT name, reason FROM name_tombstones ORDER BY name').all(),
  counter: db.prepare("SELECT value FROM board_meta WHERE key = 'agent_seq_next'").get()?.value,
  ledger: db.prepare('SELECT COUNT(*) c FROM ledger').get().c,
}));
check('migration renames INJEOLMI -> AGENTEX-002 (origin MUSE, source kept)',
  mig.agents[1].name === 'AGENTEX-002' && mig.agents[1].origin === 'MUSE' && mig.agents[1].source === 'muse',
  JSON.stringify(mig.agents[1]));
check('migration renames GROK -> AGENTEX-003 (origin XAI, source kept)',
  mig.agents[2].name === 'AGENTEX-003' && mig.agents[2].origin === 'XAI' && mig.agents[2].source === 'xai',
  JSON.stringify(mig.agents[2]));
check('migration soft-deletes GUEST-LIVE-TEST',
  mig.agents[3].name === 'GUEST-LIVE-TEST' && mig.agents[3].deleted_at !== null,
  JSON.stringify(mig.agents[3]));
check('migration tombstones old names + deleted test account',
  mig.tombs.some((t) => t.name === 'INJEOLMI' && t.reason === 'RENAMED_TO_AGENTEX-002')
  && mig.tombs.some((t) => t.name === 'GROK' && t.reason === 'RENAMED_TO_AGENTEX-003')
  && mig.tombs.some((t) => t.name === 'GUEST-LIVE-TEST' && t.reason === 'DELETED'),
  JSON.stringify(mig.tombs));
check('migration backfills founder origin MUSE (no overwrite)',
  mig.agents[0].name === 'AGENTEX-001' && mig.agents[0].origin === 'MUSE',
  JSON.stringify(mig.agents[0]));
check('migration sets counter to 4 (next new agent AGENTEX-004)', mig.counter === '4', `counter=${mig.counter}`);
check('migration writes NO ledger rows', mig.ledger === 0, `ledger=${mig.ledger}`);

// Boot the server on the migrated DB (no seed — the fixture is the DB)
// and register: the next new agent must be AGENTEX-004.
const { c: c2, up: up2, kill: kill2 } = await bootServer({ port: 3144, dbPath: db2, seed: false, extraEnv: { AGENTEX_RENAME_SEQ: '1' } });
try {
  check('part 2 server boots on migrated DB', up2);
  const b = await c2.get('/api/getboard');
  check('live board shows AGENTEX-001/002/003, GUEST-LIVE-TEST absent',
    b.json.agents.map((a) => a.name).sort().join(',') === 'AGENTEX-001,AGENTEX-002,AGENTEX-003',
    b.json.agents.map((a) => a.name).join(','));
  check('live board agent count 3', b.json.stats.agentCount === 3, `agentCount=${b.json.stats.agentCount}`);
  check('live ledger still 0 rows (rename wrote nothing)', b.json.ledger.length === 0, `ledger=${b.json.ledger.length}`);
  const r = await c2.api('/api/createagent', {});
  check('first registration on migrated DB is AGENTEX-004', r.json.ok === true && r.json.name === 'AGENTEX-004', JSON.stringify(r.json).slice(0, 100));
} finally {
  await kill2();
  rmSync(dir2, { recursive: true, force: true });
}

console.log(failures === 0 ? `\nSEQUENTIAL NAMES E2E: ALL ${checks} PASS` : `\nSEQUENTIAL NAMES E2E: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
