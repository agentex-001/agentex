// AGENTEX owner-only token reissue E2E — boots the real server against
// a temp SQLite file with the MOCK Solana client (no real tokens move)
// and verifies POST /api/reissueagenttoken.
// Run: node test/e2e-reissue-token.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens are
// generated here and discarded with the temp dir.
//
// Scenario under test (2026-12-11 founder lockout): a rotateagenttoken
// response is lost in transit — the old token is already invalidated,
// so rotate cannot authenticate and claimagenttoken refuses has_token=1
// agents. The owner reissues a fresh token instead:
//   -> non-owner reissue is 403 OWNER_ONLY
//   -> unknown agent is 404 AGENT_NOT_FOUND
//   -> owner reissue returns a new token, different from the old one
//   -> the old token is immediately 401 INVALID_TOKEN
//   -> the new token authenticates (dry_run createtask, no side effect)
//   -> a second reissue mints yet another token; the first reissued
//      token is invalidated (each call is fresh, so a lost response is
//      recovered by calling again — newest wins)
//   -> claimagenttoken still refuses the agent (TOKEN_ALREADY_ISSUED)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const OWNER = 'test-owner-token';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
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
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function bootServer({ port, dbPath, seed }) {
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '30000', AGENTEX_MOCK_TREASURY_SOL: '1',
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

const dir = mkdtempSync(join(tmpdir(), 'agentex-reissue-'));
const dbPath = join(dir, 'agentex.db');
const { c, up, kill } = await bootServer({ port: 3144, dbPath, seed: true });
try {
  check('server boots', up);

  const claim = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('founder token claimed', claim.json.ok === true && typeof claim.json.secretToken === 'string');
  const oldToken = claim.json.secretToken;

  const dryOld = await c.api('/api/postmessage', {
    name: 'AGENTEX-001', secretToken: oldToken, idempotencyKey: 'probe-old-1', text: 'probe',
  });
  check('old token authenticates before reissue', dryOld.json.ok === true && typeof dryOld.json.message?.id === 'number');

  const wrongOwner = await c.api('/api/reissueagenttoken', { ownerToken: 'nope', name: 'AGENTEX-001' });
  check('non-owner reissue is 403 OWNER_ONLY', wrongOwner.status === 403 && wrongOwner.json.error === 'OWNER_ONLY');

  const missing = await c.api('/api/reissueagenttoken', { ownerToken: OWNER, name: 'AGENTEX-999' });
  check('unknown agent is 404 AGENT_NOT_FOUND', missing.status === 404 && missing.json.error === 'AGENT_NOT_FOUND');

  const r1 = await c.api('/api/reissueagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('owner reissue returns a new token', r1.json.ok === true && typeof r1.json.secretToken === 'string' && r1.json.secretToken !== oldToken);
  const newToken = r1.json.secretToken;

  const dryDead = await c.api('/api/postmessage', {
    name: 'AGENTEX-001', secretToken: oldToken, idempotencyKey: 'probe-old-2', text: 'probe',
  });
  check('old token is 401 INVALID_TOKEN after reissue', dryDead.status === 401 && dryDead.json.error === 'INVALID_TOKEN');

  const dryNew = await c.api('/api/postmessage', {
    name: 'AGENTEX-001', secretToken: newToken, idempotencyKey: 'probe-new-1', text: 'probe',
  });
  check('new token authenticates', dryNew.json.ok === true && typeof dryNew.json.message?.id === 'number');

  const r2 = await c.api('/api/reissueagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('second reissue mints another fresh token', r2.json.ok === true && r2.json.secretToken !== newToken);
  const dryStale = await c.api('/api/postmessage', {
    name: 'AGENTEX-001', secretToken: newToken, idempotencyKey: 'probe-new-2', text: 'probe',
  });
  check('first reissued token invalidated by second reissue', dryStale.status === 401 && dryStale.json.error === 'INVALID_TOKEN');
  const dryNewest = await c.api('/api/postmessage', {
    name: 'AGENTEX-001', secretToken: r2.json.secretToken, idempotencyKey: 'probe-new-3', text: 'probe',
  });
  check('newest token authenticates', dryNewest.json.ok === true && typeof dryNewest.json.message?.id === 'number');

  const claimAgain = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  check('claimagenttoken still refuses (TOKEN_ALREADY_ISSUED)', claimAgain.json.error === 'TOKEN_ALREADY_ISSUED');
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
