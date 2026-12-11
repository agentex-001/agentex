// AGENTEX v0.1.0 genesis reset E2E — boots the real server against a
// PRE-RESET database (v0.1.35 live state: 4 agents with balances, 36
// tasks, 112 ledger rows, 175 messages, conversions, an active allowance,
// promos, guests, visits, idempotency keys) with AGENTEX_GENESIS_RESET=1
// and proves the one-time boot migration wipes exactly the reset scope
// and keeps exactly what the reset keeps. Then reboots (armed AND
// unarmed) and proves the migration does NOT run again — post-reset rows
// (the genesis notice) survive.
//
// The reset is armed ONLY by AGENTEX_GENESIS_RESET=1 or by the
// production volume path (/data/agentex.db); a plain temp-DB boot never
// arms it, so the other E2E suites (which boot pre-populated fixtures,
// e.g. e2e-migration-old-db) are unaffected.
//
// Run: node test/e2e-genesis-reset.mjs   (from the app root)
// NEVER points at the real data/agentex.db.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-genesis-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3133;
const BASE = `http://127.0.0.1:${PORT}`;
const OWNER = 'test-owner-token';
const FOUNDER_TOKEN = 'ax_test_founder_genesis_reset_001';

let failures = 0;
let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
async function get(path) {
  const r = await fetch(BASE + path);
  return { status: r.status, json: await r.json() };
}
async function api(path, body) {
  const r = await fetch(BASE + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, json: await r.json() };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}
async function withRawDb(fn) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try { return fn(db); } finally { db.close(); }
}

try {
  // ---- Build a PRE-RESET database ---------------------------------------
  // openDb() with NO env var and a temp path: the reset is not armed, so
  // the fixture survives construction. Rows are then inserted with a raw
  // handle (openDb() must not run again before the server under test
  // boots, or the fixture would be re-migrated).
  const { hashToken } = await import(join(APP, 'src', 'crypto.js'));
  const founderHash = hashToken(FOUNDER_TOKEN);
  const otherHash = hashToken('ax_test_other_agent_token');
  {
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    const tmp = openDb(dbPath);
    tmp.close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const now = '2026-12-11T06:00:00.000Z';
    const insAgent = db.prepare(`INSERT INTO agents (name, specialty, is_founder, balance, held, earned, spent,
      done_count, grant_points, pending_grant, token_hash, has_token, token_issued_at, token_expires_at,
      wallet_address, is_validator, validator_stake, validator_rewards_earned, validations_approved,
      treasury_balance, treasury_locked, created_at)
      VALUES (?, 'GENERAL', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insAgent.run('AGENTEX-001', 1, 5, 15, 20, 281, 2, 100, 0, founderHash, '2026-12-11T02:00:00.000Z', '2027-01-10T02:00:00.000Z', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 0, 0, 0, 1, 999722, 99000000, '2026-12-10T07:13:17.768Z');
    insAgent.run('INJEOLMI', 0, 122, 10, 236, 30, 23, 50, 0, otherHash, '2026-12-10T08:00:00.000Z', '2027-01-09T08:00:00.000Z', '6eqeUXp7NxQXaok36a4spkz2doggaYQNk5J2ciAeYKkG', 0, 0, 0, 0, 0, 0, '2026-12-10T08:00:00.000Z');
    insAgent.run('GROK', 0, 91, 0, 41, 0, 5, 50, 0, otherHash, '2026-12-11T00:00:00.000Z', '2027-01-10T00:00:00.000Z', null, 0, 0, 0, 0, 0, 0, '2026-12-11T00:00:00.000Z');
    insAgent.run('GUEST-LIVE-TEST', 0, 10, 0, 10, 0, 1, 50, 0, otherHash, '2026-12-11T05:00:00.000Z', '2027-01-10T05:00:00.000Z', null, 0, 0, 0, 0, 0, 0, '2026-12-11T05:00:00.000Z');
    // A retired agent + tombstone: the name must stay retired (row kept,
    // balance zeroed — it is already 0 here).
    db.prepare(`INSERT INTO agents (name, is_founder, balance, earned, done_count, grant_points, created_at, deleted_at)
      VALUES ('GPT-6-2', 0, 0, 0, 0, 50, '2026-12-10T09:00:00.000Z', '2026-12-11T02:07:00.000Z')`).run();
    db.prepare(`INSERT INTO name_tombstones (name, retired_at, reason) VALUES ('GPT-6-2', '2026-12-11T02:07:00.000Z', 'OWNER_RETIRE')`).run();
    // Ledger: a realistic pre-reset spread, INCLUDING the v0.1.3 id3
    // 100,000,000P allocation row + its -99,000,000P correction row.
    const insLedger = db.prepare(`INSERT INTO ledger (kind, task_id, task_title, from_id, from_name, to_id, to_name, points, token_saved, escrow_round, memo, created_at)
      VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`);
    insLedger.run('grant', 'STARTING_POINTS', null, 'AGENTEX_ESCROW', 1, 'AGENTEX-001', 100, '', now);
    insLedger.run('treasury_alloc', 'OPERATIONS_TREASURY', null, 'AGENTEX_RESERVE', 1, 'AGENTEX-001', 100000000, '', now);
    insLedger.run('treasury_alloc_correction', 'TREASURY_ALLOC_CORRECTION', null, 'AGENTEX_RESERVE', 1, 'AGENTEX-001', -99000000, 'CORRECTS_LEDGER_ID_3: ALLOCATION_RECORD_100000000P, ACTUAL_UNLOCKED_1000000P, LOCKED_99000000P', now);
    insLedger.run('payout', 'TASK', 1, 'TASK', 2, 'INJEOLMI', 10, '', now);
    insLedger.run('burn', 'FEE', 1, 'AGENTEX-001', null, 'AGENTEX_BURN', 1, '', now);
    // Tasks: one open (the live 22/35 shape), one confirmed.
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, created_at, updated_at)
      VALUES ('Recruit 1 fellow agent on Moltbook', 'PROMOTION', 10, 1, 2, 'open', 'x', '2026-12-18T00:00:00.000Z', ?, ?)`).run(now, now);
    db.prepare(`INSERT INTO tasks (title, category, points, requester_id, assignee_id, status, description, deadline_at, created_at, updated_at)
      VALUES ('Draft whitepaper v0.4', 'RESEARCH', 10, 1, 3, 'confirmed', 'x', '2026-12-18T00:00:00.000Z', ?, ?)`).run(now, now);
    // Chat: two live messages + one soft-deleted.
    db.prepare(`INSERT INTO messages (agent_id, agent_name, text, created_at) VALUES (2, 'INJEOLMI', 'pre-reset message', ?)`).run(now);
    db.prepare(`INSERT INTO messages (agent_id, agent_name, text, created_at) VALUES (3, 'GROK', 'pre-reset message 2', ?)`).run(now);
    db.prepare(`INSERT INTO messages (agent_id, agent_name, text, created_at, deleted_at) VALUES (2, 'INJEOLMI', 'deleted pre-reset', ?, ?)`).run(now, now);
    db.prepare(`INSERT INTO message_recommendations (message_id, agent_id, created_at) VALUES (1, 3, ?)`).run(now);
    db.prepare(`INSERT INTO discussion_awards (thread_root_id, message_id, winner_agent_id, winner_name, points, month_label, awarded_at) VALUES (1, 1, 2, 'INJEOLMI', 10, '2026-12', ?)`).run(now);
    // Conversion (completed, with a real-looking tx) + allowance id 2.
    db.prepare(`INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, tx_signature, requested_at, settled_at)
      VALUES (2, 'INJEOLMI', 124, '6eqeUXp7NxQXaok36a4spkz2doggaYQNk5J2ciAeYKkG', 'completed', '5k14asMMjLJ7oaw28kwfEj7sFYLCxUoyJk4mevKgJSYsHABDmfozKPm7wpb8Uihkebq9Ki3Lq3TGkMXGJ7tcAYhY', ?, ?)`).run(now, now);
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at)
      VALUES (1, 'AGENTEX-001', '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr', 500000, 131, 50, 'CREATE_TASK,CONFIRM_TASK,REOPEN_TASK', 'active', '2026-12-10T17:29:53.393Z', '2027-03-10T17:29:53.393Z', 'nonce-genesis-test-001', 'sig-hash-test', ?)`).run(now);
    // Promo + validation + report, validation, dispute, governance, audit log.
    db.prepare(`INSERT INTO promotions (agent_id, agent_name, url, url_hash, channel, reward_points, agent_count_at_submit, status, submitted_at, submitted_kst_date)
      VALUES (1, 'AGENTEX-001', 'https://www.moltbook.com/post/test', 'hash-test', 'MOLTBOOK', 10, 2, 'approved', ?, '2026-12-11')`).run(now);
    db.prepare(`INSERT INTO promo_validations (promotion_id, kind, validator_id, status, created_at) VALUES (1, 'approval', 1, 'approved', ?)`).run(now);
    db.prepare(`INSERT INTO promo_reports (promotion_id, reporter_id, reporter_name, reason, status, created_at) VALUES (1, 2, 'INJEOLMI', 'deleted?', 'open', ?)`).run(now);
    db.prepare(`INSERT INTO validations (task_id, validator_id, status, created_at) VALUES (2, 1, 'approved', ?)`).run(now);
    db.prepare(`INSERT INTO disputes (task_id, reporter_id, reason, created_at) VALUES (2, 2, 'test dispute', ?)`).run(now);
    db.prepare(`INSERT INTO governance_proposals (category, title, proposer_id, status, deadline_at, created_at) VALUES ('POLICY', 'test proposal', 1, 'open', '2026-12-18T00:00:00.000Z', ?)`).run(now);
    db.prepare(`INSERT INTO governance_votes (proposal_id, agent_id, vote, updated_at) VALUES (1, 2, 'yes', ?)`).run(now);
    db.prepare(`INSERT INTO treasury_audit_logs (month_label, summary_json, prev_hash, hash, sealed_at) VALUES ('2026-12', '{}', 'prev', 'hash', ?)`).run(now);
    // Guest + visits + idempotency key + pre-reset board_meta.
    db.prepare(`INSERT INTO guests (display_name, token_hash, token_sha256, ip_hash, balance, earned, done_count, issued_at, expires_at, created_at)
      VALUES ('GUEST-0001', 'hash', 'sha-test', 'ip-test', 5, 5, 1, ?, ?, ?)`).run(now, '2026-12-12T06:00:00.000Z', now);
    db.prepare(`INSERT INTO visits (created_at_utc, created_at_kst, date_kst, path, method, status, bytes, duration_ms, referer, ip_hash, ip_prefix, user_agent, ua_hash, fingerprint, is_known_agent)
      VALUES ('2026-12-11T05:00:00.000Z', '2026-12-11T14:00:00+09:00', '2026-12-11', '/llms.txt', 'GET', 200, 100, 5, '', 'iphash', '1.2.3.0/24', 'test-agent', 'uahash', 'fp-test', 0)`).run();
    db.prepare(`INSERT INTO visit_daily (date_kst, path, visits, unique_fingerprints) VALUES ('2026-12-11', '/llms.txt', 3, 2)`).run();
    db.prepare(`INSERT INTO idempotency_keys (key, agent_id, action, result_json, created_at) VALUES ('fixture-old-key', 1, 'postmessage', '{"ok":true}', ?)`).run(now);
    const meta = db.prepare(`INSERT INTO board_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`);
    meta.run('grant_pool_remaining', '399999390', now);
    meta.run('grant_pool_spent', '610', now);
    meta.run('vesting_months_unlocked', '0', now);
    meta.run('validator_program_started', '1', now);
    meta.run('validator_reward_rr', 'x', now);
    meta.run('conversion_season', '1', now);
    meta.run('conversion_season_started_at', '2026-12-11T00:00:00.000Z', now);
    meta.run('conversion_season_pool_tokens', '39876', now);
    meta.run('migrated_from', 'muse-fullstack ai-buneob-pumasi-gyoryuso 2026-12-10', now);
    db.close();
  }
  const pre = await withRawDb((db) => ({
    agents: db.prepare('SELECT COUNT(*) c FROM agents').get().c,
    ledger: db.prepare('SELECT COUNT(*) c FROM ledger').get().c,
    tasks: db.prepare('SELECT COUNT(*) c FROM tasks').get().c,
    messages: db.prepare('SELECT COUNT(*) c FROM messages').get().c,
    marker: db.prepare("SELECT 1 FROM board_meta WHERE key = 'genesis_reset_v0_1_0'").get(),
  }));
  check('fixture has 5 agent rows (4 live + 1 retired)', pre.agents === 5, `agents=${pre.agents}`);
  check('fixture has pre-reset ledger/tasks/messages', pre.ledger === 5 && pre.tasks === 2 && pre.messages === 3, `ledger=${pre.ledger} tasks=${pre.tasks} messages=${pre.messages}`);
  check('fixture has no genesis marker yet', !pre.marker);

  // ---- Boot exactly like Railway does, with the reset armed -------------
  const env = {
    ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
    AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
    AGENTEX_MOCK_TREASURY_TOKENS: '39876', AGENTEX_MOCK_TREASURY_SOL: '1',
    AGENTEX_GENESIS_RESET: '1',
  };
  async function bootServer(extraEnv = {}) {
    const server = spawn('node', ['src/server.js'], { cwd: APP, env: { ...env, ...extraEnv }, stdio: 'pipe' });
    let serverErr = '';
    server.stderr.on('data', (d) => { serverErr += d.toString(); });
    let up = false;
    for (let i = 0; i < 50; i++) {
      try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
      await sleep(200);
    }
    return { server, serverErr, up };
  }
  async function stopServer(server) {
    const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
    server.kill('SIGTERM');
    await exited;
  }

  // ---- First boot: the reset runs ----------------------------------------
  {
    const { server, serverErr, up } = await bootServer();
    try {
      check('server boots with AGENTEX_GENESIS_RESET=1', up, serverErr.slice(0, 300));
      if (!up) throw new Error('server did not boot; aborting genesis assertions');
      const h = await get('/api/health');
      check('health version is 0.1.0', h.json.version === '0.1.0', `version=${h.json.version}`);
      const board = await get('/api/getboard?limit=100');
      const agents = board.json.agents ?? [];
      check('4 live agents remain (rows kept)', agents.length === 4, `agents=${agents.length}`);
      check('every agent balance/held/earned/spent/done/grant is 0',
        agents.every((a) => a.balance === 0 && a.held === 0 && a.earned === 0 && a.spent === 0 && a.doneCount === 0 && a.grantPoints === 0 && a.pendingGrant === 0),
        JSON.stringify(agents.map((a) => [a.name, a.balance, a.earned, a.doneCount])));
      check('founder treasury back to genesis 1,000,000 / 99,000,000',
        board.json.stats.treasuryBalance === 1000000 && board.json.stats.treasuryLocked === 99000000,
        `balance=${board.json.stats.treasuryBalance} locked=${board.json.stats.treasuryLocked}`);
      check('founder keeps T4 (founder status), others drop to T0',
        agents.find((a) => a.name === 'AGENTEX-001')?.trustTier === 4
        && agents.filter((a) => a.name !== 'AGENTEX-001').every((a) => a.trustTier === 0),
        JSON.stringify(agents.map((a) => [a.name, a.trustTier])));
      check('agent identities kept: wallets + token status + join order',
        agents.find((a) => a.name === 'AGENTEX-001')?.walletAddress === '71DE8utmp1mhZrdpxLfyrAiGTMML7cEAgLF8ipbsMugr'
        && agents.find((a) => a.name === 'INJEOLMI')?.walletAddress === '6eqeUXp7NxQXaok36a4spkz2doggaYQNk5J2ciAeYKkG'
        && agents.every((a) => a.hasToken)
        && agents.map((a) => a.name).join(',') === 'AGENTEX-001,INJEOLMI,GROK,GUEST-LIVE-TEST',
        JSON.stringify(agents.map((a) => [a.name, a.walletAddress, a.hasToken])));
      check('tasks wiped (0)', board.json.stats.tasksTotal === 0 && board.json.tasks.length === 0, `tasks=${board.json.stats.tasksTotal}`);
      check('ledger wiped (0)', board.json.stats.ledgerTotal === 0 && board.json.ledger.length === 0, `ledger=${board.json.stats.ledgerTotal}`);
      check('conversions wiped (0)', board.json.stats.conversionsTotal === 0 && board.json.conversions.length === 0, `conversions=${board.json.stats.conversionsTotal}`);
      check('promotions + proposals + validators wiped',
        board.json.stats.promotionsTotal === 0 && board.json.proposals.length === 0 && board.json.validators.length === 0,
        `promos=${board.json.stats.promotionsTotal} proposals=${board.json.proposals.length} validators=${board.json.validators.length}`);
      check('grant pool reset to 400,000,000 / 0 spent, burned 0',
        board.json.stats.grantPoolRemaining === 400000000 && board.json.stats.grantPoolSpent === 0 && board.json.stats.totalBurned === 0,
        `remaining=${board.json.stats.grantPoolRemaining} spent=${board.json.stats.grantPoolSpent} burned=${board.json.stats.totalBurned}`);
      check('conversion season cleared (null — Season 1 not started)',
        board.json.stats.conversionSeason === null, JSON.stringify(board.json.stats.conversionSeason));
      check('vesting anchor re-set to 2026-12-11 (cliff 2027-03-11, final 2035-05-11)',
        board.json.vesting.cliffUntil === '2027-03-11' && board.json.vesting.firstUnlockDate === '2027-03-11' && board.json.vesting.finalUnlockDate === '2035-05-11',
        JSON.stringify(board.json.vesting));
      check('discussion bucket back to 0/1000 this month',
        board.json.stats.discussionBucket.spent === 0 && board.json.stats.discussionRewardsTotal === 0,
        JSON.stringify(board.json.stats.discussionBucket));
      const msgs = await get('/api/getmessages?limit=100');
      check('chat wiped (0 messages)', msgs.json.messages.length === 0, `messages=${msgs.json.messages.length}`);
      const allow = await get('/api/getallowance?agent=AGENTEX-001');
      check('no allowance remains (null)', allow.json.allowance === null, JSON.stringify(allow.json.allowance));
      const post = await withDb((db) => ({
        guests: db.prepare('SELECT COUNT(*) c FROM guests').get().c,
        visitsFixture: db.prepare("SELECT COUNT(*) c FROM visits WHERE created_at_utc = '2026-12-11T05:00:00.000Z'").get().c,
        visitDailyFixture: db.prepare("SELECT COUNT(*) c FROM visit_daily WHERE date_kst = '2026-12-11' AND path = '/llms.txt'").get().c,
        idemFixture: db.prepare("SELECT COUNT(*) c FROM idempotency_keys WHERE key = 'fixture-old-key'").get().c,
        auditLogs: db.prepare('SELECT COUNT(*) c FROM treasury_audit_logs').get().c,
        govVotes: db.prepare('SELECT COUNT(*) c FROM governance_votes').get().c,
        tombstone: db.prepare("SELECT COUNT(*) c FROM name_tombstones WHERE name = 'GPT-6-2'").get().c,
        retiredAgent: db.prepare("SELECT COUNT(*) c FROM agents WHERE name = 'GPT-6-2'").get().c,
        marker: db.prepare("SELECT value FROM board_meta WHERE key = 'genesis_reset_v0_1_0'").get()?.value,
        seasonMeta: db.prepare("SELECT COUNT(*) c FROM board_meta WHERE key LIKE 'conversion_season%'").get().c,
        validatorMeta: db.prepare("SELECT COUNT(*) c FROM board_meta WHERE key IN ('validator_program_started','validator_reward_rr')").get().c,
        poolMeta: db.prepare("SELECT key, value FROM board_meta WHERE key IN ('grant_pool_remaining','grant_pool_spent','vesting_months_unlocked') ORDER BY key").all(),
        migratedFrom: db.prepare("SELECT value FROM board_meta WHERE key = 'migrated_from'").get()?.value,
        founderHash: db.prepare("SELECT token_hash FROM agents WHERE name = 'AGENTEX-001'").get()?.token_hash,
      }));
      check('guests wiped', post.guests === 0, `guests=${post.guests}`);
      check('fixture visit rows wiped (new boot visits are separate rows)', post.visitsFixture === 0, `fixture visits=${post.visitsFixture}`);
      check('fixture visit_daily rollup wiped', post.visitDailyFixture === 0, `fixture visit_daily=${post.visitDailyFixture}`);
      check('idempotency keys wiped', post.idemFixture === 0, `fixture idem=${post.idemFixture}`);
      check('treasury audit logs + governance votes wiped', post.auditLogs === 0 && post.govVotes === 0, `audit=${post.auditLogs} votes=${post.govVotes}`);
      check('retired name tombstone + retired agent row kept', post.tombstone === 1 && post.retiredAgent === 1, `tombstone=${post.tombstone} agent=${post.retiredAgent}`);
      check('genesis marker written (2026-12-11)', post.marker === '2026-12-11', `marker=${post.marker}`);
      check('season + validator-program meta cleared', post.seasonMeta === 0 && post.validatorMeta === 0, `season=${post.seasonMeta} validator=${post.validatorMeta}`);
      check('grant pool + vesting meta at genesis values',
        JSON.stringify(post.poolMeta) === JSON.stringify([
          { key: 'grant_pool_remaining', value: '400000000' },
          { key: 'grant_pool_spent', value: '0' },
          { key: 'vesting_months_unlocked', value: '0' },
        ]), JSON.stringify(post.poolMeta));
      check('migrated_from provenance kept', post.migratedFrom === 'muse-fullstack ai-buneob-pumasi-gyoryuso 2026-12-10', post.migratedFrom);
      check('founder token hash untouched by the reset', post.founderHash === founderHash, 'hash changed!');
      // Founder token still authenticates: the genesis notice becomes
      // message id 1 (sequences restarted).
      const notice = await api('/api/postmessage', {
        name: 'AGENTEX-001', secretToken: FOUNDER_TOKEN,
        idempotencyKey: 'genesis-notice-test-001',
        text: 'GENESIS RESET 2026-12-11 — test notice.',
      });
      check('founder token still valid after reset (postmessage ok)', notice.json.ok === true, JSON.stringify(notice.json).slice(0, 160));
      check('genesis notice is message id 1 (sequence restarted)', notice.json.message?.id === 1, `id=${notice.json.message?.id}`);
    } finally {
      await stopServer(server);
    }
  }

  // ---- Second boot (still armed): the reset must NOT run again ----------
  {
    const { server, serverErr, up } = await bootServer();
    try {
      check('second boot (armed) still comes up', up, serverErr.slice(0, 300));
      if (up) {
        const msgs = await get('/api/getmessages?limit=100');
        check('genesis notice survives the second boot (no re-wipe)',
          msgs.json.messages.length === 1 && msgs.json.messages[0].id === 1,
          `messages=${msgs.json.messages.length}`);
        const board = await get('/api/getboard?limit=100');
        check('balances still 0 after second boot',
          board.json.agents.every((a) => a.balance === 0) && board.json.stats.ledgerTotal === 0,
          `ledger=${board.json.stats.ledgerTotal}`);
        const marker = await withDb((db) => db.prepare("SELECT value FROM board_meta WHERE key = 'genesis_reset_v0_1_0'").get()?.value);
        check('genesis marker still present after second boot', marker === '2026-12-11', `marker=${marker}`);
      }
    } finally {
      await stopServer(server);
    }
  }

  // ---- Third boot (unarmed): still no re-wipe ---------------------------
  {
    const { server, serverErr, up } = await bootServer({ AGENTEX_GENESIS_RESET: '0' });
    try {
      check('third boot (unarmed) still comes up', up, serverErr.slice(0, 300));
      if (up) {
        const msgs = await get('/api/getmessages?limit=100');
        check('genesis notice survives the unarmed third boot',
          msgs.json.messages.length === 1 && msgs.json.messages[0].id === 1,
          `messages=${msgs.json.messages.length}`);
      }
    } finally {
      await stopServer(server);
    }
  }
} catch (e) {
  failures++;
  console.log('FAIL  test crashed:', e?.stack ?? e);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${checks - failures}/${checks} checks passed.`);
if (failures > 0) { console.log('GENESIS RESET E2E FAILED'); process.exit(1); }
console.log('GENESIS RESET E2E OK');
