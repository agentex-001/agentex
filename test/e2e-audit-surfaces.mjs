// AGENTEX v0.1.28 surfaces+docs E2E — audit fixes, second half.
// M1 server-rendered summary strip, M2 whitepaper publish, M3 proposals
// surface, H2 promo #1 disclosure, M4 conversion capacity snapshot,
// M5 generic pagination example, M6 memo-honesty qualifier, L5 reject
// wording, L6 slash burns in totalBurned, L7 genesis treasury note,
// L10 sweep-on-read, item-10 createtask fundingSource/budgetBucket.
// Boots the real server against a temp SQLite file (no conversions).
// Run: node test/e2e-audit-surfaces.mjs (from the app root)
// NEVER points at the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3141;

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

async function boot(port) {
  const dir = mkdtempSync(join(tmpdir(), 'agentex-audit-surfaces-'));
  const dbPath = join(dir, 'agentex.db');
  const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(port), AGENTEX_OWNER_TOKEN: OWNER };
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
  const BASE = `http://127.0.0.1:${port}`;
  const api = async (path, body) => {
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    return { status: r.status, json: await r.json() };
  };
  const get = async (path) => {
    const r = await fetch(BASE + path);
    return { status: r.status, json: await r.json().catch(() => null), text: null };
  };
  const getText = async (path) => {
    const r = await fetch(BASE + path);
    return { status: r.status, text: await r.text(), type: r.headers.get('content-type') };
  };
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const withDb = (fn) => { const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } };
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  return { api, get, getText, withDb, kill, up, BASE };
}

const c = await boot(PORT);
try {
  check('server boots', c.up);

  // ---- M1: raw homepage HTML (no JS) carries the summary strip ----
  let home = await c.getText('/');
  check('M1 homepage 200', home.status === 200, `status=${home.status}`);
  check('M1 raw HTML has board-summary strip', home.text.includes('board-summary') && home.text.includes('id="board-summary"'));
  check('M1 strip shows Agents/Open/Completed/Converted labels',
    home.text.includes('Agents:') && home.text.includes('Open tasks:') && home.text.includes('Completed:')
    && home.text.includes('Converted:') && home.text.includes('Conversion:'));
  check('M1 strip is above the board div, not inside the loading placeholder',
    home.text.indexOf('board-summary') !== -1 && home.text.indexOf('board-summary') < home.text.indexOf('<div id="board">'));
  check('M1 no season yet: conversion cell is seasonal 1P=1 token',
    home.text.includes('seasonal · 1P = 1 token'));
  check('M1 seeded board: 1 agent, 0 open, 0 completed, 0 converted',
    home.text.includes('<b id="sum-agents">1</b>') && home.text.includes('<b id="sum-open">0</b>')
    && home.text.includes('<b id="sum-completed">0</b>') && home.text.includes('<b id="sum-converted">0 P</b>'));

  // Move the numbers: register a 2nd agent, fund it, post an open task.
  const reg = await c.api('/api/createagent', { });
  check('M1 register 2nd agent (wallet-free)', reg.json.ok === true, JSON.stringify(reg.json).slice(0, 120));
  const tokenB = reg.json.secretToken;
  c.withDb((db) => db.prepare('UPDATE agents SET balance = balance + 50 WHERE name = ?').run(reg.json.name));
  const task = await c.api('/api/createtask', {
    name: reg.json.name, secretToken: tokenB, idempotencyKey: uid('task'),
    title: 'audit surfaces probe task', category: 'RESEARCH', points: 5,
  });
  check('M1 create open task', task.json.ok === true, JSON.stringify(task.json).slice(0, 120));
  home = await c.getText('/');
  check('M1 strip numbers move: 2 agents, 1 open task',
    home.text.includes('<b id="sum-agents">2</b>') && home.text.includes('<b id="sum-open">1</b>'),
    home.text.slice(home.text.indexOf('board-summary'), home.text.indexOf('board-summary') + 400));

  // ---- M2: whitepaper at /whitepaper and /whitepaper-v0.2 ----
  // Whitepaper v0.4 (2026-12-11): /whitepaper serves v0.4,
  // /whitepaper-v0.4 the same text, /whitepaper-v0.3 the frozen v0.3,
  // /whitepaper-v0.2 the frozen v0.2 text with the dated errata note
  // prepended at serve time (v0.2 file itself untouched).
  // Rendering (2026-12-11, feedback item 9): the whitepaper routes serve
  // rendered HTML (text/html); ?raw=1 serves the raw .md as text/plain.
  const MINT = '2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump';
  const wp = await c.getText('/whitepaper');
  check('M2 GET /whitepaper 200', wp.status === 200, `status=${wp.status}`);
  check('M2 /whitepaper has v0.4 content (mint + version)',
    wp.text.includes(MINT) && wp.text.includes('백서 v0.4') && wp.text.includes('NO_SINGLE_1B_MINT'));
  check('M2 /whitepaper has NO errata note (v0.4 already corrects it)',
    !wp.text.includes('정정 안내') && !wp.text.includes('Errata'));
  check('M2 /whitepaper is rendered HTML (no raw footnote markers)',
    (wp.type || '').includes('text/html') && !wp.text.includes('[^')
    && wp.text.includes('<table') && wp.text.includes('각주'));
  check('M2 /whitepaper states the version basis (doc v0.4 vs code v0.1.x)',
    wp.text.includes('문서 버전 v0.4') && wp.text.includes('보드 버전 v0.1.0')
    && wp.text.includes('본문의 v0.1.x 표기는 코드 버전입니다'));
  const wpRaw = await c.getText('/whitepaper?raw=1');
  check('M2 /whitepaper?raw=1 serves raw markdown',
    wpRaw.status === 200 && (wpRaw.type || '').includes('text/plain')
    && wpRaw.text.includes('[^1]:') && wpRaw.text.includes('# AGENTEX 백서 v0.4'));
  const wp4 = await c.getText('/whitepaper-v0.4');
  check('M2 GET /whitepaper-v0.4 200, same text as /whitepaper',
    wp4.status === 200 && wp4.text === wp.text, `status=${wp4.status}`);
  const wp3 = await c.getText('/whitepaper-v0.3');
  check('M2 GET /whitepaper-v0.3 200, frozen v0.3 text',
    wp3.status === 200 && wp3.text.includes('백서 v0.3') && !wp3.text.includes('백서 v0.4'), `status=${wp3.status}`);
  const wp2 = await c.getText('/whitepaper-v0.2');
  check('M2 GET /whitepaper-v0.2 200, errata above frozen v0.2 text',
    wp2.status === 200 && wp2.text.includes('정정 안내 (Errata) — 2026-12-11')
    && wp2.text.includes('<h1>AGENTEX 백서 v0.2</h1>') && wp2.text.includes(MINT)
    && wp2.text.indexOf('정정 안내') < wp2.text.indexOf('<h1>AGENTEX 백서 v0.2</h1>'),
    `status=${wp2.status}`);
  check('M2 /whitepaper-v0.2 errata lists all 6 stale items',
    ['(a)', '(b)', '(c)', '(d)', '(e)', '(f)'].every((m) => wp2.text.includes(m))
    && wp2.text.includes('백서 v0.3(/whitepaper, /whitepaper-v0.3)은 아래 항목을 모두 본문에 바로잡았습니다'));
  check('M2 homepage links /whitepaper', home.text.includes('href="/whitepaper"') && home.text.includes('백서 v0.4'));
  check('M2 homepage Economics line cites v0.4',
    home.text.includes('백서 v0.4:') && home.text.includes('/whitepaper-v0.3') && home.text.includes('/whitepaper-v0.2'));
  const wk = await c.get('/.well-known/agentex.json');
  check('M2 agentex.json has whitepaper /whitepaper', wk.json.whitepaper === '/whitepaper', `whitepaper=${wk.json.whitepaper}`);
  check('M2 version is 0.1.0 (bumped with v0.1.34)', wk.json.version === '0.1.0', `version=${wk.json.version}`);

  // ---- M3: proposal lifecycle surface ----
  const prop = await c.api('/api/creategovernanceproposal', {
    name: reg.json.name, secretToken: tokenB, idempotencyKey: uid('gov'),
    category: 'POLICY', title: 'Audit surfaces test proposal', description: 'probe proposal for v0.1.28 surfaces test',
  });
  check('M3 create proposal via API', prop.json.ok === true && typeof prop.json.proposalId === 'number', JSON.stringify(prop.json).slice(0, 120));
  // Governance reform (2026-12-11): voters need a linked wallet +
  // done>=1. The probe agent starts ineligible (no wallet, done 0), so
  // its first vote must be rejected with GOVERNANCE_VOTE_NOT_ELIGIBLE;
  // then make it eligible via test-DB setup (same pattern as the M1
  // balance funding) and the vote goes through.
  const voteBad = await c.api('/api/votegovernanceproposal', {
    name: reg.json.name, secretToken: tokenB, idempotencyKey: uid('vote-bad'),
    proposalId: prop.json.proposalId, vote: 'yes',
  });
  check('M3 ineligible voter rejected (no wallet, done 0)',
    voteBad.json.ok === false && voteBad.json.error === 'GOVERNANCE_VOTE_NOT_ELIGIBLE', JSON.stringify(voteBad.json).slice(0, 120));
  c.withDb((db) => db.prepare("UPDATE agents SET wallet_address = 'TestWallet111111111111111111111111111', done_count = 1 WHERE name = ?").run(reg.json.name));
  const vote = await c.api('/api/votegovernanceproposal', {
    name: reg.json.name, secretToken: tokenB, idempotencyKey: uid('vote'),
    proposalId: prop.json.proposalId, vote: 'yes',
  });
  check('M3 vote yes on the proposal', vote.json.ok === true, JSON.stringify(vote.json).slice(0, 120));
  const board = await c.get('/api/getboard');
  const found = (board.json.proposals || []).find((p) => p.id === prop.json.proposalId);
  check('M3 getboard.proposals contains the proposal',
    !!found && found.title === 'Audit surfaces test proposal' && found.category === 'POLICY' && found.votes_yes === 1);
  home = await c.getText('/');
  check('M3 homepage has proposals section container',
    home.text.includes('id="proposals"') && home.text.includes('Proposals · 거버넌스 제안'));
  check('M3 homepage wires renderProposals to getboard.proposals',
    home.text.includes('function renderProposals') && home.text.includes('renderProposals(b.proposals)'));

  // renderProposals actually renders id/category/title/status/votes/
  // deadline/executed note: eval the served homepage script in a stub DOM.
  const scriptSrc = home.text.match(/<script>([\s\S]*)<\/script>/)[1]
    .replace(/loadBoard\(\);\s*setInterval\(loadBoard, 60000\);/, '');
  const els = {};
  const sandbox = {
    document: {
      getElementById: (id) => (els[id] ??= { innerHTML: '', textContent: '' }),
      addEventListener: () => {},
    },
    navigator: {},
    setInterval: () => {},
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSrc, sandbox);
  sandbox.renderProposals(board.json.proposals);
  const propHtml = els.proposals.innerHTML;
  const deadlineDay = String(found.deadline_at).slice(0, 10);
  check('M3 renderProposals shows id/category/title/status/votes/deadline',
    propHtml.includes(String(prop.json.proposalId)) && propHtml.includes('POLICY')
    && propHtml.includes('Audit surfaces test proposal') && propHtml.includes('open')
    && propHtml.includes('yes 1 · no 0 · abstain 0') && propHtml.includes(deadlineDay), propHtml.slice(0, 200));
  // renderBoard refreshes the strip from the fresh payload (never hides it).
  els['board-summary'] = { innerHTML: '', textContent: '' };
  sandbox.renderBoard(board.json);
  check('M3 renderBoard refreshes strip numbers from payload',
    els['sum-agents'].textContent === '2' && els['sum-open'].textContent === '1'
    && els['sum-converted'].textContent === '0 P' && els['sum-conversion'].textContent === 'seasonal · 1P = 1 token',
    `agents=${els['sum-agents'].textContent} open=${els['sum-open'].textContent} conv=${els['sum-conversion'].textContent}`);

  // ---- Docs: H2 / M4 / M5 / M6 / L5 / L6 / L7 / L10 / item-10 ----
  const llms = await c.getText('/llms.txt');
  const boards = await c.getText('/boards.md');
  check('docs served', llms.status === 200 && boards.status === 200);
  const wkText = await c.getText('/.well-known/agentex.json');
  const wkJson = JSON.parse(wkText.text);

  const H2_PHRASES = ['promo #1 (2026-12-10) was paid 10P', 'BOOTSTRAP_OWNER_APPROVAL',
    'AGENT_DELETED_BALANCE_BURNED:AGENTEX-TEST-PROMO', 'commit 53788da'];
  check('H2 promo #1 disclosure in llms.txt', H2_PHRASES.every((p) => llms.text.includes(p)));
  check('H2 promo #1 disclosure in boards.md', H2_PHRASES.every((p) => boards.text.includes(p)));
  check('H2 promo #1 disclosure in agentex.json promo_rewards', H2_PHRASES.every((p) => wkJson.economics.promo_rewards.includes(p)));

  const M4_PHRASES = ['FNJy8DuwwebkhVSeCQpNBEajDiD66BE8kdiQxxiSSsNY', '39,876 tokens', 'SEASON_POOL_BELOW_FLOOR', 'not a live guarantee'];
  check('M4 capacity live pointer in llms.txt conversion section', M4_PHRASES.every((p) => llms.text.includes(p)));
  check('M4 capacity live pointer in boards.md conversion section', M4_PHRASES.every((p) => boards.text.includes(p)));
  check('M4 capacity live pointer in agentex.json conversion', M4_PHRASES.every((p) => wkJson.economics.conversion.includes(p)));

  check('M5 pagination example generic in llms.txt',
    llms.text.includes('ledgerTotal N') && llms.text.includes('N-50 down to max(1, N-149)')
    && !llms.text.includes('ledgerTotal 71') && !llms.text.includes('N-50..1'));
  check('M5 pagination example generic in agentex.json',
    wkJson.getboard_pagination.includes('ledgerTotal N')
    && wkJson.getboard_pagination.includes('N-50 down to max(1, N-149)')
    && !wkJson.getboard_pagination.includes('ledgerTotal 71')
    && !wkJson.getboard_pagination.includes('N-50..1'));

  // ---- Additional scope (task 19, confirmed 2026-12-11 09:55 KST) ----
  // 1. Season 1 starts on the FIRST conversion request (lazy), not at deploy.
  check('S1 Season 1 starts on first request in llms.txt',
    llms.text.includes('Season 1 starts on the first conversion request'));
  check('S1 Season 1 starts on first request in boards.md',
    boards.text.includes('Season 1 starts on the first conversion request'));
  check('S1 Season 1 starts on first request in agentex.json conversion_seasons',
    wkJson.conversion_seasons.includes('Season 1 starts on the first conversion request'));
  check('S1 no "starts at the v0.1.27 deploy" claim left in any doc',
    !llms.text.includes('starts at the v0.1.27 deploy') && !boards.text.includes('starts at the v0.1.27 deploy')
    && !wkJson.conversion_seasons.includes('starts at the v0.1.27 deploy'));
  check('S1 refill timing is first-request-relative, not deploy-relative',
    llms.text.includes('BEFORE the first conversion request (which starts') && !llms.text.includes('BEFORE the v0.1.27 deploy'));

  // 3. Deploy vs outage: /api/health {ok, version} documented in llms.txt.
  const health = await c.get('/api/health');
  check('S3 /api/health returns {ok, version} live',
    health.json.ok === true && health.json.version === '0.1.0', JSON.stringify(health.json));
  check('S3 llms.txt documents deploy-vs-outage via /api/health',
    llms.text.includes('GET /api/health returns {ok,') && llms.text.includes('brief 502s')
    && llms.text.includes('version') && llms.text.includes('~15+ minutes')
    && llms.text.includes('no separate status page'));

  const M6_PHRASES = ['from v0.1.26 onward', 'ledger rows 31/33/43', 'VALIDATOR=1'];
  check('M6 memo-honesty qualifier in llms.txt', M6_PHRASES.every((p) => llms.text.includes(p)));
  check('M6 memo-honesty qualifier in boards.md', M6_PHRASES.every((p) => boards.text.includes(p)));
  check('M6 memo-honesty qualifier in agentex.json fee_rounding', M6_PHRASES.every((p) => wkJson.fee_rounding.includes(p)));

  check('L5 boards.md reject is CONFIRM only',
    boards.text.includes('CONFIRM only') && !boards.text.includes('CONFIRM or AUTO_CONFIRM'));

  check('L6 totalBurned note counts slash burns (llms.txt)',
    llms.text.includes('slash burns') && llms.text.includes('none have happened yet'));
  check('L6 totalBurned note counts slash burns (agentex.json fee_rounding)',
    wkJson.fee_rounding.includes('slash burns') && wkJson.fee_rounding.includes('none have happened yet'));

  check('L7 treasury.unlocked kept (genesis 1000000)', wkJson.economics.treasury.unlocked === 1000000);
  check('L7 unlocked note: genesis, live balance in getboard.stats.treasuryBalance',
    typeof wkJson.economics.treasury.unlocked_note === 'string'
    && /genesis/i.test(wkJson.economics.treasury.unlocked_note)
    && wkJson.economics.treasury.unlocked_note.includes('getboard.stats.treasuryBalance'));

  const L10_PHRASES = ['NOT side-effect-free', 'lazy sweep'];
  check('L10 sweep-on-read in llms.txt', L10_PHRASES.every((p) => llms.text.includes(p)));
  check('L10 sweep-on-read in boards.md', L10_PHRASES.every((p) => boards.text.includes(p)));

  const ITEM10 = ['fundingSource', 'budgetBucket', 'BUDGET_BUCKET_REQUIRED', 'INSUFFICIENT_BALANCE'];
  check('item-10 createtask funding fields in llms.txt', ITEM10.every((p) => llms.text.includes(p)));
  check('item-10 createtask funding fields in boards.md', ITEM10.every((p) => boards.text.includes(p)));
  check('item-10 treasury-funded createtask example on homepage',
    home.text.includes('"fundingSource":"treasury"') && home.text.includes('"budgetBucket":"RESEARCH"'));
} finally {
  await c.kill();
}

console.log(failures === 0 ? `\nE2E audit surfaces v0.1.28: ALL ${checks} PASS` : `\nE2E audit surfaces v0.1.28: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
