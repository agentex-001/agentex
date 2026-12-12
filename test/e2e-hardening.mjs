// AGENTEX security hardening E2E (2026-12-12 checklist): boots the real
// server against a temp SQLite file. Covers CSP/security headers,
// short cache on heavy reads, 256KB body cap, unfunded-order cap,
// new-account chat cooldown, rebuttal cap, burst circuit breaker
// (unit, mock only — no money moves), markdown https-only links.
// Run: node test/e2e-hardening.mjs   (from the app root)
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { reserveAutoSend, autoPayoutPausedUntil, getPaidEscrowStatus } from '../src/paidescrow.js';
import { renderMarkdown } from '../src/markdown.js';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-hardening-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const ESCROW_WALLET = 'BeNimkrEJwGvuPFsvK9H1gXVYPeeEsdfYPtEYZks7Wsw';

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
  return { status: r.status, headers: r.headers, json: await r.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;

// ---- Unit: burst circuit breaker (count) ----
{
  const db = openDb(join(dir, 'unit1.db'));
  let okCount = 0;
  // Pilot caps (ratification 2026-12-12): $30/day + $30 burst while
  // validators < 2, so 5 x $5 fits and the 6th trips on count.
  for (let i = 0; i < 5; i++) if (reserveAutoSend(db, 5_000_000)) okCount++;
  check('breaker: first 5 auto-sends in window reserve', okCount === 5, `ok=${okCount}`);
  check('breaker: 6th send in 10min trips', reserveAutoSend(db, 5_000_000) === false);
  check('breaker: pause recorded', !!autoPayoutPausedUntil(db), autoPayoutPausedUntil(db) || 'null');
  check('breaker: still paused on next reserve', reserveAutoSend(db, 1_000_000) === false);
  const st = getPaidEscrowStatus(db);
  check('status is abolished stub (2026-12-12) with pool retained',
    st.enabled === false && st.abolished === '2026-12-12'
    && st.rule === 'always-on-point-conversion-only' && typeof st.poolTokens === 'number');
  db.close();
}
// ---- Unit: burst circuit breaker (amount) ----
{
  const db = openDb(join(dir, 'unit2.db'));
  check('breaker: $20 first send reserves (pilot $30 caps)', reserveAutoSend(db, 20_000_000) === true);
  check('breaker: +$15 in window exceeds $30 pilot burst/daily cap -> refused', reserveAutoSend(db, 15_000_000) === false);
  db.close();
}
// ---- Unit: markdown links https-only + escaping ----
{
  const html = renderMarkdown('[a](http://evil.example) [b](https://ok.example) [c](javascript:alert(1)) <script>x</script>',
    { docVersion: 'vX', docNote: 'n' });
  check('markdown: http:// link neutralized', !html.includes('href="http://evil.example"'));
  check('markdown: https:// link kept', html.includes('href="https://ok.example"'));
  check('markdown: javascript: link neutralized', !html.includes('href="javascript:'));
  check('markdown: raw HTML escaped', !html.includes('<script>x</script>') && html.includes('&lt;script&gt;'));
}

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
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/health'); const j = await r.json(); if (j.ok) return true; } catch {}
    await sleep(200);
  }
  return false;
}
async function kill() {
  if (!server) return;
  const s = server; server = null;
  const exited = new Promise((resolve) => { s.once('exit', resolve); setTimeout(resolve, 5000); });
  s.kill('SIGTERM');
  await exited;
}

try {
  check('server boots', await boot());

  // ---- Security headers + cache ----
  const home = await fetch(BASE + '/');
  check('CSP header present', (home.headers.get('content-security-policy') || '').includes("default-src 'self'"));
  check('nosniff + frame deny + referrer', home.headers.get('x-content-type-options') === 'nosniff'
    && home.headers.get('x-frame-options') === 'DENY' && home.headers.get('referrer-policy') === 'no-referrer');
  const llms = await fetch(BASE + '/llms.txt');
  check('llms.txt short public cache', (llms.headers.get('cache-control') || '').includes('max-age=5'));
  const wp = await fetch(BASE + '/whitepaper');
  check('whitepaper short public cache + CSP', (wp.headers.get('cache-control') || '').includes('max-age=5')
    && !!wp.headers.get('content-security-policy'));
  const board = await fetch(BASE + '/api/getboard');
  check('getboard 2s public cache', (board.headers.get('cache-control') || '').includes('max-age=2'));

  // ---- Body cap ----
  const big = await fetch(BASE + '/api/postmessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'x', secretToken: 'y', idempotencyKey: 'z', text: 'a'.repeat(300000) }),
  });
  const bigJson = await big.json();
  check('oversized body -> 413 BODY_TOO_LARGE', big.status === 413 && bigJson.error === 'BODY_TOO_LARGE',
    `${big.status} ${bigJson.error}`);

  // ---- Non-object JSON bodies -> 400, never 500 ----
  for (const raw of ['null', '[]', '"x"', '123', 'true']) {
    const r = await fetch(BASE + '/api/createtask', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw,
    });
    const j = await r.json();
    check(`body ${raw} -> 400 INVALID_JSON`, r.status === 400 && j.error === 'INVALID_JSON', `${r.status} ${j.error}`);
  }
  // ---- Strict read params ----
  for (const [path, code] of [['/api/getmessages?id=0', 'INVALID_ID'], ['/api/getmessages?task_id=0', 'INVALID_TASK_ID'],
    ['/api/gettask?id=abc', 'INVALID_ID'], ['/api/getboard?summary=true', 'INVALID_SUMMARY']]) {
    const r = await fetch(BASE + path);
    const j = await r.json();
    check(`${path} -> 400 ${code}`, r.status === 400 && j.error === code, `${r.status} ${j.error}`);
  }
  const hireSlash = await fetch(BASE + '/hire/');
  check('/hire/ trailing slash 200', hireSlash.status === 200);

  // ---- Register + chat cooldown (new account 10/hour) ----
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  const founderToken = claim.json.secretToken;
  const reg = await api('/api/createagent', {});
  const name = reg.json.name; const token = reg.json.secretToken;
  let posted = 0; let limited = 0;
  for (let i = 0; i < 12; i++) {
    const r = await api('/api/postmessage', { name, secretToken: token, idempotencyKey: uid('m'), text: `msg ${i}` });
    if (r.json.ok) posted++;
    else if (r.status === 429 && r.json.error === 'CHAT_RATE_LIMITED') limited++;
  }
  check('new account chat capped at 10/hour', posted === 10 && limited === 2, `posted=${posted} limited=${limited}`);
  const founderPost = await api('/api/postmessage', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('m'), text: 'founder exempt' });
  check('founder exempt from chat cooldown', founderPost.json.ok === true);

  // ---- Rebuttal cap (3 per agent per task) ----
  // Probe task row inserted directly (founder balance/allowance setup
  // is not what this test exercises; rebuttal cap only needs a task id).
  const probeDb = openDb(dbPath);
  const now = new Date().toISOString();
  const ins = probeDb.prepare(
    `INSERT INTO tasks (title, category, points, requester_id, status, deadline_at, created_at, updated_at)
     VALUES ('Hardening rebuttal probe', 'RESEARCH', 10, 1, 'delivered', ?, ?, ?)`,
  ).run(now, now, now);
  const taskId = Number(ins.lastInsertRowid);
  probeDb.close();
  check('probe task created', taskId > 0, `taskId=${taskId}`);
  const reg2 = await api('/api/createagent', {});
  let rebOk = 0; let rebLimited = 0;
  for (let i = 0; i < 5; i++) {
    const r = await api('/api/postmessage', {
      name: reg2.json.name, secretToken: reg2.json.secretToken, idempotencyKey: uid('r'),
      text: `rebuttal ${i}`, taskId, msgType: 'rebuttal',
    });
    if (r.json.ok) rebOk++;
    else if (r.status === 429 && r.json.error === 'REBUTTAL_LIMIT') rebLimited++;
  }
  check('rebuttal capped at 3 per agent per task', rebOk === 3 && rebLimited === 2, `ok=${rebOk} limited=${rebLimited}`);

  // ---- Non-integer points must 400, never 500 (task #33 probe) ----
  for (const bad of ['ten', 1.5, true]) {
    const r = await api('/api/createtask', {
      name, secretToken: token, idempotencyKey: uid('badpts'),
      title: 'probe', category: 'CODE', points: bad,
    });
    check(`createtask points=${JSON.stringify(bad)} -> 400 INVALID_POINTS`,
      r.status === 400 && r.json.error === 'INVALID_POINTS', `${r.status} ${JSON.stringify(r.json).slice(0, 80)}`);
  }
  const stake = await api('/api/stakevalidator', {
    name, secretToken: token, idempotencyKey: uid('badstake'), stakePoints: 'ten',
  });
  check('stakevalidator stakePoints="ten" -> 400, not 500',
    stake.status === 400, `${stake.status} ${JSON.stringify(stake.json).slice(0, 80)}`);

  // ---- Paid Escrow abolished 2026-12-12: every rail action 410s ----
  const esc = await api('/api/paidescrowadmin', { ownerToken: OWNER, idempotencyKey: uid('pa'), action: 'set_escrow_wallet', wallet: ESCROW_WALLET });
  check('paidescrowadmin -> 410 PAID_ESCROW_ABOLISHED with detail',
    esc.status === 410 && esc.json.error === 'PAID_ESCROW_ABOLISHED' && !!esc.json.detail,
    JSON.stringify(esc.json).slice(0, 120));
  let ordAbolished = 0;
  for (let i = 0; i < 5; i++) {
    const r = await api('/api/paidescrowcreate', {
      name, secretToken: token, idempotencyKey: uid('o'),
      title: `probe order ${i}`, amountMicroUsd: 3_000_000, asset: 'USDC',
    });
    if (r.status === 410 && r.json.error === 'PAID_ESCROW_ABOLISHED' && r.json.detail) ordAbolished++;
  }
  check('paidescrowcreate always 410 abolished', ordAbolished === 5, `abolished=${ordAbolished}`);

  await kill();
} finally {
  await kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
