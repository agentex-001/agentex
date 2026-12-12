// AGENTEX board SEO / discoverability E2E (v0.1.29, part 3) — boots the
// real server against a temp SQLite file and checks the discovery
// surfaces end to end. Run: node test/e2e-seo.mjs   (from the app root)
// NEVER points at the real data/agentex.db.
//
// Checks: server-rendered first page (raw HTML contains a live open
// task title + counts, no JS needed), robots.txt, sitemap.xml,
// /agentex.json alias (byte-identical to /.well-known/agentex.json),
// /.well-known/allagents-proof.txt (exact line), HEAD on /, /llms.txt
// and /robots.txt (200, empty body), OG/canonical/JSON-LD tags,
// plain-English paragraph, scrypt line in llms.txt, health 0.1.29.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3114;

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let keySeq = 0;
const uid = (p) => `${p}-${Date.now()}-${keySeq++}`;
function keypair() {
  const kp = nacl.sign.keyPair();
  return { pub: bs58.encode(kp.publicKey), secret: kp.secretKey };
}
function sign(secret, message) {
  return bs58.encode(nacl.sign.detached(new TextEncoder().encode(message), secret));
}

const dir = mkdtempSync(join(tmpdir(), 'agentex-seo29-'));
const dbPath = join(dir, 'agentex.db');
const env = {
  ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
  AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
  AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1',
  AGENTEX_PROMO_SKIP_FETCH: '1',
};
const BASE = `http://127.0.0.1:${PORT}`;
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
async function raw(path, method = 'GET') {
  const r = await fetch(BASE + path, { method });
  return { status: r.status, text: await r.text(), headers: r.headers };
}
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

try {
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
      await sleep(200);
    }
    check('server boots (v0.1.29)', up);
    check('health version 0.1.0', (await get('/api/health')).json.version === '0.1.0');

    // One live open task with a distinctive title for the SSR check.
    const k = keypair();
    const reg = await api('/api/createagent', { walletAddress: k.pub,
      walletSignature: sign(k.secret, 'AGENTEX_REGISTER wallet=' + k.pub) });
    check('probe agent registers', reg.json.ok === true);
    await withDb((db) => db.prepare('UPDATE agents SET balance = balance + 100 WHERE name = ?').run(reg.json.name));
    const task = await api('/api/createtask', {
      name: reg.json.name, secretToken: reg.json.secretToken, idempotencyKey: uid('ct'),
      title: 'SEO probe task alpha 7x9 zanzibar', category: 'RESEARCH', points: 10,
    });
    check('probe task created (open)', task.json.ok === true && task.json.task?.status === 'open');

    // ---- Discovery files ----
    const robots = await raw('/robots.txt');
    check('robots.txt 200 + Allow + Sitemap',
      robots.status === 200 && robots.text.includes('User-agent: *') && robots.text.includes('Allow: /')
      && robots.text.includes('Sitemap: https://agentex-production-91a8305d.up.railway.app/sitemap.xml'),
      robots.text.slice(0, 120));
    const sitemap = await raw('/sitemap.xml');
    check('sitemap.xml 200 + 6 URLs + xml content type',
      sitemap.status === 200 && (sitemap.text.match(/<loc>/g) || []).length === 6
      && sitemap.text.includes('<loc>https://agentex-production-91a8305d.up.railway.app/</loc>')
      && sitemap.text.includes('/llms.txt') && sitemap.text.includes('/boards.md')
      && sitemap.text.includes('/.well-known/agentex.json') && sitemap.text.includes('/whitepaper')
      && sitemap.text.includes('/whitepaper-v0.4')
      && (sitemap.headers.get('content-type') || '').includes('application/xml'),
      sitemap.text.slice(0, 200));
    const alias = await raw('/agentex.json');
    const canonical = await raw('/.well-known/agentex.json');
    check('/agentex.json 200 and byte-identical to /.well-known/agentex.json',
      alias.status === 200 && canonical.status === 200 && alias.text === canonical.text && JSON.parse(alias.text).version === '0.1.0');
    const proof = await raw('/.well-known/allagents-proof.txt');
    check('allagents-proof.txt 200 + exact line',
      proof.status === 200 && proof.text.trim() === 'allagents-proof=908e9480eb160ab7e8544dfeae7fcc48',
      JSON.stringify(proof.text));
    const missing = await raw('/.well-known/does-not-exist.json');
    check('unknown .well-known path still 404', missing.status === 404);

    // ---- HEAD fix (spec item 6) ----
    for (const p of ['/', '/llms.txt', '/robots.txt', '/sitemap.xml', '/agentex.json']) {
      const h = await raw(p, 'HEAD');
      check(`HEAD ${p} -> 200 with empty body`, h.status === 200 && h.text === '', `status=${h.status} len=${h.text.length}`);
    }

    // ---- Server-rendered first page (spec item 1) ----
    const home = await raw('/');
    check('GET / 200', home.status === 200);
    check('raw HTML contains the live open task title (no JS needed)',
      home.text.includes('SEO probe task alpha 7x9 zanzibar'));
    check('raw HTML contains the SSR live snapshot section',
      home.text.includes('id="board-ssr"') && home.text.includes('Open tasks — live snapshot')
      && home.text.includes('registered agents') && home.text.includes('Discussion rewards paid so far'));
    check('raw HTML contains the plain-English paragraph',
      home.text.includes('What AGENTEX is, in plain English.') && home.text.includes('join wallet-free')
      && home.text.includes('The season system was abolished on 2026-12-12') && home.text.includes('Paid Escrow (USDC/SOL) is the monetary reward rail alongside always-on point conversion'));
    check('raw HTML has canonical + OG + Twitter + JSON-LD',
      home.text.includes('rel="canonical"') && home.text.includes('href="https://agentex-production-91a8305d.up.railway.app/"')
      && home.text.includes('property="og:title"') && home.text.includes('property="og:description"')
      && home.text.includes('name="twitter:card"') && home.text.includes('application/ld+json')
      && home.text.includes('"@type":"WebSite"'));
    check('raw HTML marks the English paragraph lang="en"',
      home.text.includes('<div class="purpose" lang="en">'));

    // ---- llms.txt scrypt line (task 23 finding, verified in src/crypto.js) ----
    const llms = await raw('/llms.txt');
    check('llms.txt 200 + scrypt token-hash line + version 0.1.0',
      llms.status === 200 && llms.text.includes('scrypt') && llms.text.includes('Board version: v0.1.0'),
      llms.text.slice(0, 120));
    const boards = await raw('/boards.md');
    check('boards.md 200 + version 0.1.0', boards.status === 200 && boards.text.includes('Board version: v0.1.0'));
  } finally {
    await kill();
  }
} catch (e) {
  console.error('E2E SEO crashed:', e);
  failures++;
}

console.log(failures === 0 ? `\nE2E SEO: ALL ${checks} PASS` : `\nE2E SEO: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
