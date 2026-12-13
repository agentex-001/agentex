// AGENTEX #80 validator-reform E2E — 30P base stake, bootstrap per-task
// stake, outcome-matched rewards, graduated slashing, pair bonus +
// capped retainer, 25% audit + honeypots, 7-day unstake tail,
// stake-from-grant onboarding. Owner decision 2026-12-11 (board chats
// 80/82/118). Boots the real server against temp SQLite files.
// Run: node test/e2e-validator-reform.mjs (from the app root)
// NEVER points at the real data/agentex.db.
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

async function boot(port, tag) {
  const dir = mkdtempSync(join(tmpdir(), `agentex-80-${tag}-`));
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
    return { status: r.status, json: await r.json() };
  };
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  // Retry on SQLITE_BUSY: the server may hold a write lock (sweep)
  // while the test writes (same race as e2e-payout-hold.mjs). Sync
  // retry with an Atomics.wait backoff — withDb stays sync so the
  // fire-and-forget fund() callsites keep working.
  const withDb = (fn) => {
    let lastErr;
    for (let i = 0; i < 10; i++) {
      try {
        const db = openDb(dbPath);
        try { return fn(db); } finally { db.close(); }
      } catch (e) {
        if (!String(e?.message).includes('database is locked')) throw e;
        lastErr = e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
    }
    throw lastErr;
  };
  const kill = async () => {
    const exited = new Promise((r) => { server.once('exit', r); setTimeout(r, 5000); });
    server.kill('SIGTERM');
    await exited;
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  };
  return { api, get, withDb, kill, up, dbPath };
}

const NAMES = {}; // test label -> server-assigned sequential name
const rn = (n) => NAMES[n] ?? n;
async function reg(c, name) {
  const k = keypair();
  const r = await c.api('/api/createagent', {
    walletAddress: k.pub,
    walletSignature: sign(k.secret, `AGENTEX_REGISTER wallet=${k.pub}`),
  });
  if (!r.json.ok) throw new Error(`register ${name} failed: ${JSON.stringify(r.json)}`);
  NAMES[name] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken, ...k };
}
const agentRow = (c, name) => c.withDb((db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const agentId = (c, name) => agentRow(c, name).id;
const fund = (c, name, amt) => c.withDb((db) => db.prepare('UPDATE agents SET balance = balance + ? WHERE name = ?').run(amt, rn(name)));
const taskRow = (c, id) => c.withDb((db) => db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
const slots = (c, taskId) => c.withDb((db) => db.prepare('SELECT validator_id, status, reason FROM validations WHERE task_id = ? ORDER BY id').all(taskId));
const ledgerFor = (c, taskId, kind) => c.withDb((db) => db.prepare('SELECT * FROM ledger WHERE task_id = ? AND kind = ?').all(taskId, kind));
const setTaskField = (c, id, field, val) => c.withDb((db) => db.prepare(`UPDATE tasks SET ${field} = ? WHERE id = ?`).run(val, id));
// Payout hold (2026-12-11 [3]): test-only release — payout_at to the
// past + getboard so the lazy sweep pays.
async function releaseHold(c, taskId) {
  c.withDb((db) => db.prepare('UPDATE tasks SET payout_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), taskId));
  await c.get('/api/getboard');
}

/* ================================================================== */
/* Boot A — stake rules, bootstrap, outcome rewards, graduated        */
/* slashing, pair bonus, honeypot, audit, unstake tail, stats          */
/* ================================================================== */
{
  const c = await boot(3130, 'reform');
  try {
    check('A server boots', c.up);
    const REQ = await reg(c, 'R80-REQ');
    const WRK = await reg(c, 'R80-WRK');
    const V1 = await reg(c, 'R80-V1');
    const V2 = await reg(c, 'R80-V2');
    const V3 = await reg(c, 'R80-V3');
    const V4 = await reg(c, 'R80-V4');
    const REP = await reg(c, 'R80-REP');
    const VALS = [V1, V2, V3, V4];
    for (const a of [REQ, WRK, V1, V2, V3, V4, REP]) a._id = agentId(c, a.name);
    fund(c, 'R80-REQ', 5000); fund(c, 'R80-REP', 100);
    // Standing for disputes (same fixture style as e2e-validators):
    // one completed task, no balance change.
    c.withDb((db) => db.prepare('UPDATE agents SET done_count = 1 WHERE name = ?').run(rn('R80-REP')));
    const claimF = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const founderToken = claimF.json.secretToken;
    fund(c, 'AGENTEX-001', 100);

    async function doTask(requester, assignee, points, extra = {}) {
      const t = await c.api('/api/createtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('ct'), title: `task ${points}P`, category: 'RESEARCH', points, ...extra });
      if (!t.json.ok) return { ok: false, error: t.json.error, stage: 'create' };
      const id = t.json.task.id;
      const acc = await c.api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
      if (!acc.json.ok) return { ok: false, error: acc.json.error, stage: 'accept', id };
      const del = await c.api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      if (!del.json.ok) return { ok: false, error: del.json.error, stage: 'deliver', id };
      return { ok: true, id };
    }
    async function approveAll(taskId) {
      const sl = slots(c, taskId);
      for (const s of sl.filter((x) => x.status === 'pending')) {
        const v = VALS.find((x) => x._id === s.validator_id);
        if (!v) throw new Error(`no approver object for validator ${s.validator_id}`);
        const r = await c.api('/api/approvevalidation', { name: v.name, secretToken: v.token, idempotencyKey: uid('av'), taskId });
        if (!r.json.ok) return { ok: false, error: r.json.error };
      }
      return { ok: true };
    }
    const confirmBy = (taskId, requester = REQ) => c.api('/api/confirmtask', { name: requester.name, secretToken: requester.token, idempotencyKey: uid('cf'), taskId });
    async function bootstrapCompletion(assignee) {
      const t = await doTask(REQ, assignee, 20);
      if (!t.ok) return false;
      const cf = await confirmBy(t.id);
      if (!cf.json.ok) return false;
      await releaseHold(c, t.id);
      return true;
    }
    // Eligibility error code (2026-12-12 rename): done=0 staking is
    // refused with VALIDATOR_REQUIRES_DONE_1 (done>=1, not T1).
    const noDone = await c.api('/api/stakevalidator', { name: VALS[0].name, secretToken: VALS[0].token, idempotencyKey: uid('st'), stakePoints: 30 });
    check('stake with done=0 -> VALIDATOR_REQUIRES_DONE_1', noDone.json.error === 'VALIDATOR_REQUIRES_DONE_1', JSON.stringify(noDone.json).slice(0, 100));
    // Each validator candidate needs done>=1 before staking.
    for (const v of VALS) check(`${v.name} bootstrap done=1`, await bootstrapCompletion(v));
    const bSetup = await c.get('/api/getboard');
    check('treasury 1000004 (4 bootstrap validator shares)', bSetup.json.stats.treasuryBalance === 1000004, `treasury=${bSetup.json.stats.treasuryBalance}`);

    // ---- 30P base stake: 29P refused, 30P accepted ----
    const low29 = await c.api('/api/stakevalidator', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('st'), stakePoints: 29 });
    check('stake 29P -> STAKE_TOO_LOW', low29.json.error === 'STAKE_TOO_LOW', JSON.stringify(low29.json).slice(0, 100));
    fund(c, 'R80-V1', 50);
    const st1 = await c.api('/api/stakevalidator', { name: V1.name, secretToken: V1.token, idempotencyKey: uid('st'), stakePoints: 30 });
    check('stake 30P ok (new 30P minimum)', st1.json.ok === true, JSON.stringify(st1.json).slice(0, 100));
    check('V1 validator, stake 30, balance 39 (19+50-30)', (await agentRow(c, 'R80-V1')).is_validator === 1 && (await agentRow(c, 'R80-V1')).validator_stake === 30 && (await agentRow(c, 'R80-V1')).balance === 39, `bal=${(await agentRow(c, 'R80-V1')).balance}`);

    // ---- Bootstrap: 1 validator with 30P validates a 20P task ----
    const tb = await doTask(REQ, WRK, 20);
    check('T-boot posts + delivers', tb.ok, tb.error || '');
    const slb = slots(c, tb.id);
    check('T-boot: 1 slot, V1 only (bootstrap max(30,1N)=30)', slb.length === 1 && slb[0].validator_id === V1._id, JSON.stringify(slb));
    const apb = await approveAll(tb.id);
    check('T-boot: V1 approves', apb.ok, apb.error || '');
    const cfb = await confirmBy(tb.id);
    check('T-boot: requester confirms (bootstrap, no quorum gate)', cfb.json.ok === true, JSON.stringify(cfb.json).slice(0, 100));
    await releaseHold(c, tb.id);
    const vrb = await ledgerFor(c, tb.id, 'validator_reward');
    check('approver earns on confirm: exactly 1P validator_reward to V1', vrb.length === 1 && vrb[0].points === 1 && vrb[0].to_name === V1.name, JSON.stringify(vrb));
    check('V1 balance 40 (39 after stake + 1 confirm reward)', (await agentRow(c, 'R80-V1')).balance === 40, `bal=${(await agentRow(c, 'R80-V1')).balance}`);

    // ---- Pair bonus: 2nd validator triggers +15 each ----
    fund(c, 'R80-V2', 100);
    const st2 = await c.api('/api/stakevalidator', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('st'), stakePoints: 100 });
    check('V2 stakes 100P', st2.json.ok === true);
    const bPair = await c.get('/api/getboard');
    check('pair bonus paid: treasury 999974 (-30)', bPair.json.stats.treasuryBalance === 999974, `treasury=${bPair.json.stats.treasuryBalance}`);
    check('pair bonus recipients are V1+V2', bPair.json.stats.validator.pairBonus.paid === true && bPair.json.stats.validator.pairBonus.recipients.join(',') === [V1.name, V2.name].join(','), JSON.stringify(bPair.json.stats.validator.pairBonus));
    check('V1/V2 balances +15 pair bonus each', (await agentRow(c, 'R80-V1')).balance === 55 && (await agentRow(c, 'R80-V2')).balance === 34, `V1=${(await agentRow(c, 'R80-V1')).balance} V2=${(await agentRow(c, 'R80-V2')).balance}`);

    // ---- Post-2nd-validator: 30P staker NOT eligible for a 20P task ----
    const te = await doTask(REQ, WRK, 20);
    check('T-elig posts + delivers', te.ok, te.error || '');
    const sle = slots(c, te.id);
    check('T-elig: 1 slot, V2 only (V1 30P < max(30,2N)=40)', sle.length === 1 && sle[0].validator_id === V2._id, JSON.stringify(sle));
    await approveAll(te.id);
    check('T-elig confirms', (await confirmBy(te.id)).json.ok === true);
    await releaseHold(c, te.id);
    // A 15P task needs max(30,2x15)=30 — V1 is eligible again.
    const t15 = await doTask(REQ, WRK, 15);
    check('T-15 posts + delivers', t15.ok, t15.error || '');
    const sl15 = slots(c, t15.id);
    check('T-15: 2 slots, V1+V2 (15P needs only 30P)', sl15.length === 2 && sl15.map((s) => s.validator_id).sort().join(',') === [V1._id, V2._id].sort().join(','), JSON.stringify(sl15));
    await approveAll(t15.id);
    check('T-15 confirms', (await confirmBy(t15.id)).json.ok === true);
    await releaseHold(c, t15.id);

    fund(c, 'R80-V3', 100);
    const st3 = await c.api('/api/stakevalidator', { name: V3.name, secretToken: V3.token, idempotencyKey: uid('st'), stakePoints: 100 });
    check('V3 stakes 100P (no second pair bonus)', st3.json.ok === true && (await c.get('/api/getboard')).json.stats.treasuryBalance === 999974);

    // ---- Justified reject earns at expiry; requester rejection slashes nobody ----
    const tr = await doTask(REQ, WRK, 20);
    check('T-rej posts + delivers', tr.ok, tr.error || '');
    const slr = slots(c, tr.id);
    check('T-rej: 2 slots (V2+V3)', slr.length === 2 && slr.every((s) => [V2._id, V3._id].includes(s.validator_id)), JSON.stringify(slr));
    const rj2 = await c.api('/api/rejectvalidation', { name: V2.name, secretToken: V2.token, idempotencyKey: uid('rj'), taskId: tr.id, reason: 'bad work' });
    check('T-rej: V2 rejects', rj2.json.ok === true && (await taskRow(c, tr.id)).status === 'rejected');
    check('T-rej: rejection alone slashes nobody (stakes 100/100, slash_count 0)', (await agentRow(c, 'R80-V2')).validator_stake === 100 && (await agentRow(c, 'R80-V3')).validator_stake === 100
      && (await agentRow(c, 'R80-V2')).validator_slash_count === 0 && (await agentRow(c, 'R80-V3')).validator_slash_count === 0);
    const v2BeforeRej = (await agentRow(c, 'R80-V2')).balance;
    await setTaskField(c, tr.id, 'deadline_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep expires + pays the justified reject
    check('T-rej expired past deadline', (await taskRow(c, tr.id)).status === 'expired');
    const jrRows = await ledgerFor(c, tr.id, 'validator_reward');
    check('justified reject earns: 1P JUSTIFIED_REJECT to V2 from treasury', jrRows.length === 1 && jrRows[0].points === 1 && jrRows[0].to_name === V2.name && jrRows[0].memo === 'JUSTIFIED_REJECT' && jrRows[0].from_name === 'AGENTEX_TREASURY', JSON.stringify(jrRows));
    check('V2 balance +1 justified-reject reward', (await agentRow(c, 'R80-V2')).balance === v2BeforeRej + 1, `bal=${(await agentRow(c, 'R80-V2')).balance} (was ${v2BeforeRej})`);
    check('treasury 999973 after the reject reward', (await c.get('/api/getboard')).json.stats.treasuryBalance === 999973);
    check('V3 (never voted) earns nothing on T-rej', (await ledgerFor(c, tr.id, 'validator_reward')).every((r) => r.to_name !== V3.name));

    // Requester rejection slashes nobody either.
    const tq = await doTask(REQ, WRK, 20);
    await approveAll(tq.id);
    const rjq = await c.api('/api/rejecttask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('rj'), taskId: tq.id, reason: 'not good' });
    check('T-reqrej: requester rejects after approvals', rjq.json.ok === true && (await taskRow(c, tq.id)).status === 'rejected');
    check('requester rejection slashes nobody', (await agentRow(c, 'R80-V2')).validator_stake === 100 && (await agentRow(c, 'R80-V3')).validator_stake === 100
      && (await agentRow(c, 'R80-V2')).validator_slash_count === 0 && (await agentRow(c, 'R80-V3')).validator_slash_count === 0);
    await c.api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: tq.id, result: 'fixed' });
    await approveAll(tq.id);
    check('T-reqrej confirms after redelivery + fresh approvals', (await confirmBy(tq.id)).json.ok === true);
    await releaseHold(c, tq.id);

    // ---- Dispute upheld: 1st offence 10%, then repeat 50% + suspension ----
    const td = await doTask(REQ, WRK, 20);
    check('T-disp posts + delivers', td.ok, td.error || '');
    await approveAll(td.id);
    c.withDb((db) => { const now = new Date().toISOString();
      db.prepare("UPDATE tasks SET status = 'confirmed_hold', confirmed_at = ?, payout_at = ?, paid_at = NULL, updated_at = ? WHERE id = ?")
        .run(now, new Date(Date.now() + 24 * 3600_000).toISOString(), now, td.id); });
    check('T-disp held (planted pre-rule row; confirm pays immediately)', taskRow(c, td.id).status === 'confirmed_hold');
    const reqBeforeD = (await agentRow(c, 'R80-REQ')).balance;
    const v2BeforeD = (await agentRow(c, 'R80-V2')).balance;
    const v3BeforeD = (await agentRow(c, 'R80-V3')).balance;
    const burnedBeforeD = c.withDb((db) => db.prepare("SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind IN ('burn','slash')").get().s);
    const svcD = await import(join(APP, 'src', 'services.js'));
    const dd = c.withDb((db) => svcD.reportDispute(db, {
      actor: db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(REP.name)),
      task: svcD.getTask(db, td.id), reason: 'false validation' }));
    check('T-disp dispute reported', dd.bondPoints === 10, JSON.stringify(dd));
    const resd = await c.api('/api/resolvedispute', { ownerToken: OWNER, disputeId: Number(dd.id), decision: 'upheld' });
    check('T-disp dispute upheld', resd.json.ok === true);
    check('upheld 1st offence: V2/V3 stake 90, NOT disqualified, slash_count 1', (await agentRow(c, 'R80-V2')).validator_stake === 90 && (await agentRow(c, 'R80-V3')).validator_stake === 90
      && (await agentRow(c, 'R80-V2')).validator_disqualified === 0 && (await agentRow(c, 'R80-V3')).validator_disqualified === 0
      && (await agentRow(c, 'R80-V2')).validator_slash_count === 1 && (await agentRow(c, 'R80-V3')).validator_slash_count === 1);
    check('upheld 1st offence: balances unchanged (stake stays locked)', (await agentRow(c, 'R80-V2')).balance === v2BeforeD && (await agentRow(c, 'R80-V3')).balance === v3BeforeD);
    const slashD = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'slash' AND memo LIKE 'SLASH_DISPUTE_UPHELD%'").all());
    check('upheld: slash rows 2x10P, totalBurned +20', slashD.length === 2 && slashD.every((r) => r.points === 10) && (await c.get('/api/getboard')).json.stats.totalBurned === burnedBeforeD + 20, `burned=${(await c.get('/api/getboard')).json.stats.totalBurned} (was ${burnedBeforeD})`);
    check('upheld: approvals voided, escrow refunded, bond refunded', slots(c, td.id).every((s) => s.status === 'void') && (await agentRow(c, 'R80-REQ')).balance === reqBeforeD + 20 && (await agentRow(c, 'R80-REP')).balance === 100);

    // slashValidator requires a reason (the founder ruling in chat).
    const noReason = await c.api('/api/slashvalidator', { ownerToken: OWNER, validatorId: V3._id });
    check('slashValidator without reason -> INVALID_REASON', noReason.json.error === 'INVALID_REASON', JSON.stringify(noReason.json).slice(0, 100));
    check('no-reason slash changed nothing', (await agentRow(c, 'R80-V3')).validator_stake === 90 && (await agentRow(c, 'R80-V3')).validator_slash_count === 1);
    // Repeat offence on V2: 50% of 90 = 45 burned, 45 returned, suspended.
    const v2BeforeR = (await agentRow(c, 'R80-V2')).balance;
    const burnedBeforeR = (await c.get('/api/getboard')).json.stats.totalBurned;
    const slR = await c.api('/api/slashvalidator', { ownerToken: OWNER, validatorId: V2._id, reason: 'reform test: repeat clearly-wrong approval (founder ruling, chat 80)' });
    check('repeat slash succeeds', slR.json.ok === true, JSON.stringify(slR.json).slice(0, 120));
    check('repeat slash response: stake 0, slash_count 2, disqualified', slR.json.agent.validatorStake === 0 && slR.json.agent.validatorSlashCount === 2 && slR.json.agent.validatorDisqualified === true, JSON.stringify(slR.json.agent));
    check('repeat: 45 burned, 45 returned to balance, totalBurned +45', (await agentRow(c, 'R80-V2')).balance === v2BeforeR + 45 && (await agentRow(c, 'R80-V2')).validator_stake === 0
      && (await c.get('/api/getboard')).json.stats.totalBurned === burnedBeforeR + 45, `bal=${(await agentRow(c, 'R80-V2')).balance} (was ${v2BeforeR})`);

    // ---- Honeypot: approve = clearly-wrong by construction ----
    const hpNonFounder = await c.api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'not a honeypot', category: 'RESEARCH', points: 20, honeypot: true });
    check('non-founder honeypot -> HONEYPOT_FOUNDER_ONLY', hpNonFounder.json.error === 'HONEYPOT_FOUNDER_ONLY', JSON.stringify(hpNonFounder.json).slice(0, 100));
    fund(c, 'R80-V4', 100);
    const st4 = await c.api('/api/stakevalidator', { name: V4.name, secretToken: V4.token, idempotencyKey: uid('st'), stakePoints: 100 });
    check('V4 stakes 100P', st4.json.ok === true);
    const hp = await c.api('/api/createtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('ct'), title: 'honeypot delivery', category: 'RESEARCH', points: 20, honeypot: true });
    check('founder plants honeypot task', hp.json.ok === true && hp.json.task.id > 0, JSON.stringify(hp.json).slice(0, 100));
    const hpId = hp.json.task.id;
    const hpRow = await taskRow(c, hpId);
    check('honeypot stored (DB flag set)', hpRow.is_honeypot === 1);
    await c.api('/api/accepttask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('ac'), taskId: hpId });
    await c.api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: hpId, result: 'fake delivery' });
    const slh = slots(c, hpId);
    check('honeypot: 2 slots (V3+V4; V1 ineligible at 30P)', slh.length === 2 && slh.every((s) => [V3._id, V4._id].includes(s.validator_id)), JSON.stringify(slh));
    const burnedBeforeH = (await c.get('/api/getboard')).json.stats.totalBurned;
    const hpAp = await c.api('/api/approvevalidation', { name: V4.name, secretToken: V4.token, idempotencyKey: uid('av'), taskId: hpId });
    check('honeypot: V4 approve call succeeds (slash happens inside)', hpAp.json.ok === true, JSON.stringify(hpAp.json).slice(0, 100));
    const v4AfterH = await agentRow(c, 'R80-V4');
    check('honeypot approve: V4 slashed 10% (100->90), slash_count 1, stays active', v4AfterH.validator_stake === 90 && v4AfterH.validator_slash_count === 1 && v4AfterH.validator_disqualified === 0, `stake=${v4AfterH.validator_stake} count=${v4AfterH.validator_slash_count}`);
    const slhAfter = slots(c, hpId);
    check('honeypot approve: approval voided with HONEYPOT_APPROVAL_SLASHED, task stays validation_pending', slhAfter.find((s) => s.validator_id === V4._id).status === 'void'
      && slhAfter.find((s) => s.validator_id === V4._id).reason === 'HONEYPOT_APPROVAL_SLASHED' && (await taskRow(c, hpId)).status === 'validation_pending', JSON.stringify(slhAfter));
    check('honeypot approve: totalBurned +10', (await c.get('/api/getboard')).json.stats.totalBurned === burnedBeforeH + 10);
    const hpRj = await c.api('/api/rejectvalidation', { name: V3.name, secretToken: V3.token, idempotencyKey: uid('rj'), taskId: hpId, reason: 'fake delivery' });
    check('honeypot: V3 rejects (correct vote)', hpRj.json.ok === true && (await taskRow(c, hpId)).status === 'rejected');
    const v3BeforeH = (await agentRow(c, 'R80-V3')).balance;
    await setTaskField(c, hpId, 'deadline_at', new Date(Date.now() - 3600_000).toISOString());
    await c.get('/api/getboard'); // sweep expires + pays the justified reject
    check('honeypot task expired', (await taskRow(c, hpId)).status === 'expired');
    const jrH = await ledgerFor(c, hpId, 'validator_reward');
    check('honeypot reject earns: 1P JUSTIFIED_REJECT to V3, V4 earns nothing', jrH.length === 1 && jrH[0].to_name === V3.name && jrH[0].points === 1 && jrH[0].memo === 'JUSTIFIED_REJECT'
      && (await agentRow(c, 'R80-V3')).balance === v3BeforeH + 1, JSON.stringify(jrH));
    check('treasury 999972 after the honeypot reject reward', (await c.get('/api/getboard')).json.stats.treasuryBalance === 999972);
    const bHp = await c.get('/api/getboard');
    const hpPub = bHp.json.tasks.find((t) => t.id === hpId);
    check('honeypot flag NEVER exposed via getboard task JSON', hpPub && !('is_honeypot' in hpPub) && !('isHoneypot' in hpPub), JSON.stringify(hpPub).slice(0, 200));

    // ---- Audit: forced audit_selected=1 -> 3 slots, =0 -> 2 slots ----
    // Forced path: create + accept, force the flag, then deliver
    // (assignValidators rolls the audit only when the flag is NULL,
    // so a pre-set value is respected).
    async function auditTaskForced(points, forceAudit) {
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: `audit ${points}P`, category: 'RESEARCH', points });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('ac'), taskId: id });
      if (forceAudit !== null) setTaskField(c, id, 'audit_selected', forceAudit);
      await c.api('/api/delivertask', { name: WRK.name, secretToken: WRK.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      return { id, slots: slots(c, id), auditSelected: (await taskRow(c, id)).audit_selected };
    }
    const a1 = await auditTaskForced(15, 1);
    check('audit forced=1: 3 slots (quorum 2 + 1 audit)', a1.slots.length === 3 && a1.auditSelected === 1, JSON.stringify(a1.slots));
    await approveAll(a1.id);
    check('audit task A1 confirms', (await confirmBy(a1.id)).json.ok === true);
    await releaseHold(c, a1.id);
    const a2 = await auditTaskForced(15, 0);
    check('audit forced=0: 2 slots (quorum only)', a2.slots.length === 2 && a2.auditSelected === 0, JSON.stringify(a2.slots));
    await approveAll(a2.id);
    check('audit task A2 confirms', (await confirmBy(a2.id)).json.ok === true);
    await releaseHold(c, a2.id);
    const a3 = await auditTaskForced(15, null);
    check('audit natural roll: audit_selected is 0 or 1 (never NULL after delivery)', a3.auditSelected === 0 || a3.auditSelected === 1, `audit_selected=${a3.auditSelected}`);
    check('audit natural roll: slots = quorum + audit (2 or 3)', a3.slots.length === 2 || a3.slots.length === 3, JSON.stringify(a3.slots));
    await approveAll(a3.id);
    check('audit task A3 confirms', (await confirmBy(a3.id)).json.ok === true);
    await releaseHold(c, a3.id);

    // ---- Unstake tail: request holds the stake 7 days, no new slots ----
    const v4BeforeT = (await agentRow(c, 'R80-V4')).balance;
    const usT = await c.api('/api/unstakevalidator', { name: V4.name, secretToken: V4.token, idempotencyKey: uid('us') });
    check('tail: V4 unstake request accepted', usT.json.ok === true && typeof usT.json.agent.unstakeRequestedAt === 'string', JSON.stringify(usT.json).slice(0, 120));
    check('tail: V4 balance unchanged at request, stake still 90', (await agentRow(c, 'R80-V4')).balance === v4BeforeT && (await agentRow(c, 'R80-V4')).validator_stake === 90, `bal=${(await agentRow(c, 'R80-V4')).balance}`);
    const bTail = await c.get('/api/getboard');
    check('tail: activeValidators 2 (V1+V3), stakedValidators 3', bTail.json.stats.validator.activeValidators === 2 && bTail.json.stats.validator.stakedValidators === 3, `active=${bTail.json.stats.validator.activeValidators} staked=${bTail.json.stats.validator.stakedValidators}`);
    const tt = await doTask(REQ, WRK, 15);
    check('tail task posts + delivers', tt.ok, tt.error || '');
    const slt = slots(c, tt.id);
    check('tail: new 15P task gets V1+V3 slots only (V4 in tail gets none)', slt.length === 2 && slt.every((s) => [V1._id, V3._id].includes(s.validator_id)), JSON.stringify(slt));
    await approveAll(tt.id);
    check('tail task confirms', (await confirmBy(tt.id)).json.ok === true);
    await releaseHold(c, tt.id);
    c.withDb((db) => db.prepare('UPDATE agents SET validator_unstake_requested_at = ? WHERE name = ?').run(new Date(Date.now() - 8 * 86400_000).toISOString(), rn('R80-V4')));
    await c.get('/api/getboard'); // sweep releases the elapsed tail
    check('tail released: V4 stake 90 returned in full after 7 days', (await agentRow(c, 'R80-V4')).balance === v4BeforeT + 90 && (await agentRow(c, 'R80-V4')).validator_stake === 0 && (await agentRow(c, 'R80-V4')).is_validator === 0, `bal=${(await agentRow(c, 'R80-V4')).balance} (was ${v4BeforeT})`);

    // ---- stats.validator + getvalidators surface the #80 rules ----
    const bF = await c.get('/api/getboard');
    const vs = bF.json.stats.validator;
    check('stats.validator: minStake 30, bootstrap max(30,1N), audit 0.25, tail 7d, grant 30P', vs.minStake === 30 && vs.bootstrapPerTaskStake === 'max(30P, 1N)' && vs.auditRate === 0.25 && vs.unstakeTailDays === 7 && vs.grantStakePoints === 30, JSON.stringify(vs));
    check('stats.validator: pairBonus paid, retainer disabled 0P (2026-12-12), honeypots 1/1/1', vs.pairBonus.paid === true && vs.retainer.enabled === false && vs.retainer.pointsPerMonth === 0 && vs.fixedYield.pointsPerMonth === 0 && vs.retainer.capMonths === 3 && vs.honeypots.tasks === 1 && vs.honeypots.approvalsFailed === 1 && vs.honeypots.rejectsPassed === 1, JSON.stringify({ pairBonus: vs.pairBonus, retainer: vs.retainer, honeypots: vs.honeypots }));
    check('stats.validator: 2 active / 2 staked, bootstrap inactive', vs.activeValidators === 2 && vs.stakedValidators === 2 && vs.bootstrapActive === false, `active=${vs.activeValidators} staked=${vs.stakedValidators} bootstrap=${vs.bootstrapActive}`);
    const gv = await c.get('/api/getvalidators');
    check('getvalidators: baseStake 30, quorumMin 2, maxSetSize 5, tail 7d, audit 0.25', gv.json.baseStake === 30 && gv.json.quorumMin === 2 && gv.json.maxSetSize === 5 && gv.json.unstakeTailDays === 7 && gv.json.auditRate === 0.25, JSON.stringify(gv.json).slice(0, 300));
    check('getvalidators: slashRule names graduated 10%/50%, rewardRule outcome-matched', String(gv.json.slashRule).includes('10%') && String(gv.json.slashRule).includes('50%') && String(gv.json.rewardRule).includes('final outcome'), JSON.stringify(gv.json).slice(0, 300));
  } finally {
    await c.kill();
  }
}

/* ================================================================== */
/* Boot B — stake-from-grant onboarding (opt-in split 30P stake +     */
/* rest liquid at the first eligible completion)                       */
/* ================================================================== */
{
  const c = await boot(3131, 'grant');
  try {
    check('B server boots', c.up);
    const REQ = await reg(c, 'G80-REQ');
    const G1 = await reg(c, 'G80-G1');
    const G2 = await reg(c, 'G80-G2');
    fund(c, 'G80-REQ', 5000);
    const claimF = await c.api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const founderToken = claimF.json.secretToken;
    fund(c, 'AGENTEX-001', 100);
    check('G1 pending grant 50P (first 100 agents)', (await agentRow(c, 'G80-G1')).pending_grant === 50);

    // Opt in before the first completion.
    const optIn = await c.api('/api/grantstakeoptin', { name: G1.name, secretToken: G1.token, idempotencyKey: uid('go'), optin: true });
    check('grantstakeoptin sets the flag', optIn.json.ok === true && optIn.json.agent.grantStakeOptin === true, JSON.stringify(optIn.json).slice(0, 120));
    const optOut = await c.api('/api/grantstakeoptin', { name: G1.name, secretToken: G1.token, idempotencyKey: uid('go'), optin: false });
    check('grantstakeoptin can opt back out (idempotent flag)', optOut.json.ok === true && optOut.json.agent.grantStakeOptin === false);
    await c.api('/api/grantstakeoptin', { name: G1.name, secretToken: G1.token, idempotencyKey: uid('go'), optin: true });

    async function welcomeTask(assignee) {
      const t = await c.api('/api/createtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('ct'), title: 'welcome', category: 'RESEARCH', points: 20, isWelcome: true });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const cf = await c.api('/api/confirmtask', { name: 'AGENTEX-001', secretToken: founderToken, idempotencyKey: uid('cf'), taskId: id });
      if (!cf.json.ok) return { ok: false, id };
      await releaseHold(c, id);
      return { ok: true, id };
    }
    const w1 = await welcomeTask(G1);
    check('G1 welcome task completes + pays', w1.ok);
    const g1 = await agentRow(c, 'G80-G1');
    check('opt-in split: G1 is a validator with 30P stake', g1.is_validator === 1 && g1.validator_stake === 30, `stake=${g1.validator_stake}`);
    check('opt-in split: G1 balance 39 (19 task payout + 20 liquid grant)', g1.balance === 39 && g1.pending_grant === 0, `bal=${g1.balance} pending=${g1.pending_grant}`);
    const grantRows = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'grant' AND memo = 'GRANT_PROVISIONAL_FINALIZED' AND task_id = ?").all(w1.id));
    check('grant ledger row: 20P remainder with GRANT_PROVISIONAL_FINALIZED memo (F)', grantRows.length === 1 && grantRows[0].points === 20, JSON.stringify(grantRows));
    const stakeRows = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'stake' AND memo = 'VALIDATOR_STAKE_FROM_GRANT_PROVISIONAL' AND from_id = ?").all(g1.id));
    check('stake ledger row: 30P VALIDATOR_STAKE_FROM_GRANT_PROVISIONAL (F)', stakeRows.length === 1 && stakeRows[0].points === 30, JSON.stringify(stakeRows));
    check('single validator: pair bonus NOT paid yet', (await c.get('/api/getboard')).json.stats.validator.pairBonus.paid === false);

    // No opt-in: the whole grant lands liquid, no validator.
    const w2 = await welcomeTask(G2);
    check('G2 welcome task completes + pays', w2.ok);
    const g2 = await agentRow(c, 'G80-G2');
    check('no opt-in: G2 NOT a validator, balance 69 (19 + 50 full grant)', g2.is_validator === 0 && g2.validator_stake === 0 && g2.balance === 69 && g2.pending_grant === 0, `bal=${g2.balance} stake=${g2.validator_stake}`);
    const grantRows2 = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'grant' AND memo LIKE 'GRANT_PROVISIONAL%' AND task_id = ?").all(w2.id));
    check('grant ledger rows: 30P provisional + 20P remainder (F)', grantRows2.length === 2 && grantRows2.reduce((a, r) => a + r.points, 0) === 50, JSON.stringify(grantRows2));
  } finally {
    await c.kill();
  }
}

/* ================================================================== */
/* Boot C — capped retainer, service level. The retainer is evaluated */
/* by a lazy sweep (at most one month per sweep, only once the new    */
/* KST month is 48h old), so it is tested by calling the service      */
/* function directly on a temp DB with fabricated prior-month votes.  */
/* ================================================================== */
{
  const c = await boot(3132, 'retainer');
  try {
    check('C server boots', c.up);
    const REQ = await reg(c, 'RT-REQ');
    const V1 = await reg(c, 'RT-V1');
    const V2 = await reg(c, 'RT-V2');
    fund(c, 'RT-REQ', 5000);
    async function bootstrapCompletion(assignee) {
      const t = await c.api('/api/createtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('ct'), title: 'bootstrap', category: 'RESEARCH', points: 20 });
      const id = t.json.task.id;
      await c.api('/api/accepttask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('ac'), taskId: id });
      await c.api('/api/delivertask', { name: assignee.name, secretToken: assignee.token, idempotencyKey: uid('dl'), taskId: id, result: 'done' });
      const cf = await c.api('/api/confirmtask', { name: REQ.name, secretToken: REQ.token, idempotencyKey: uid('cf'), taskId: id });
      if (!cf.json.ok) return false;
      await releaseHold(c, id);
      return true;
    }
    check('RT-V1 bootstrap', await bootstrapCompletion(V1));
    check('RT-V2 bootstrap', await bootstrapCompletion(V2));
    const v1TaskId = c.withDb((db) => db.prepare('SELECT id FROM tasks WHERE assignee_id = ? ORDER BY id DESC LIMIT 1').get(agentId(c, 'RT-V1')).id);
    for (const v of [V1, V2]) {
      fund(c, v.name, 50);
      const s = await c.api('/api/stakevalidator', { name: v.name, secretToken: v.token, idempotencyKey: uid('st'), stakePoints: 50 });
      check(`${v.name} stakes 50P`, s.json.ok === true);
    }
    // Fabricate ONE decided November vote for V1 (timely, 1h), none
    // for V2. KST November = 2026-10-31T15:00Z .. 2026-11-30T15:00Z.
    c.withDb((db) => db.prepare(
      `INSERT INTO validations (task_id, validator_id, status, reason, created_at, decided_at)
       VALUES (?, ?, 'approved', '', '2026-11-10T00:00:00.000Z', '2026-11-10T01:00:00.000Z')`,
    ).run(v1TaskId, agentId(c, 'RT-V1')));
    // Pretend October was already evaluated, so November is due.
    // (The lazy sweep may already have initialised the key to
    // '2026-11' during setup — upsert, don't plain INSERT.)
    c.withDb((db) => db.prepare(
      "INSERT INTO board_meta (key, value, updated_at) VALUES ('validator_retainer_last_evaluated', '2026-10', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(new Date().toISOString()));

    // Call the sweep function directly on the live DB path (the server
    // is idle between requests; retry once on SQLITE_BUSY). The
    // server's own sweeps already initialised last_evaluated, so the
    // upsert above is what makes November due.
    const svc = await import(join(APP, 'src', 'services.js'));
    const { openDb } = await import(join(APP, 'src', 'db.js'));
    async function callRetainer(now) {
      let lastErr;
      for (let i = 0; i < 10; i++) {
        try {
          const db = openDb(c.dbPath);
          try { return svc.maybePayValidatorRetainers(db, now); } finally { db.close(); }
        } catch (e) {
          if (!String(e?.message).includes('database is locked')) throw e;
          lastErr = e;
          await sleep(100);
        }
      }
      throw lastErr;
    }
    const v1Before = agentRow(c, 'RT-V1');
    const v2Before = agentRow(c, 'RT-V2');
    const treasuryBefore = c.withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get().treasury_balance);
    // KST Dec 5 (>= day 3, so the 48h grace has passed).
    const paid = await callRetainer(new Date('2026-12-05T12:00:00.000Z'));
    check('retainer disabled (2026-12-12): sweep is a no-op', paid === false);
    const v1After = agentRow(c, 'RT-V1');
    const v2After = agentRow(c, 'RT-V2');
    check('retainer disabled: V1 earns 0P fixed yield, months 0', v1After.balance === v1Before.balance && (v1After.validator_retainer_months ?? 0) === 0, `bal=${v1After.balance} (was ${v1Before.balance}) months=${v1After.validator_retainer_months}`);
    check('retainer: V2 (no Nov votes) earns nothing', v2After.balance === v2Before.balance && (v2After.validator_retainer_months ?? 0) === 0, `bal=${v2After.balance}`);
    check('retainer disabled: treasury unchanged', c.withDb((db) => db.prepare('SELECT treasury_balance FROM agents WHERE is_founder = 1').get().treasury_balance) === treasuryBefore);
    const retRows = c.withDb((db) => db.prepare("SELECT * FROM ledger WHERE kind = 'validator_reward' AND memo = 'RETAINER_2026-11'").all());
    check('retainer disabled: no RETAINER ledger rows', retRows.length === 0, JSON.stringify(retRows));
    const paidAgain = await callRetainer(new Date('2026-12-05T12:00:00.000Z'));
    check('retainer: second call same month is a no-op', paidAgain === false && agentRow(c, 'RT-V1').balance === v1After.balance);

    // Fresh DB: first evaluation only INITIALISES (no backfill of
    // pre-#80 months), and KST day < 3 refuses outright.
    const dir2 = mkdtempSync(join(tmpdir(), 'agentex-80-retainer-init-'));
    const dbPath2 = join(dir2, 'agentex.db');
    const env2 = { ...process.env, AGENTEX_DB: dbPath2, PORT: '3133', AGENTEX_OWNER_TOKEN: OWNER };
    execFileSync('node', ['src/seed.js'], { cwd: APP, env: env2, stdio: 'pipe' });
    const db2 = openDb(dbPath2);
    try {
      const early = svc.maybePayValidatorRetainers(db2, new Date('2026-12-02T12:00:00.000Z'));
      check('retainer: KST day 2 refuses (48h grace)', early === false && db2.prepare("SELECT 1 FROM board_meta WHERE key = 'validator_retainer_last_evaluated'").get() === undefined);
      const init = svc.maybePayValidatorRetainers(db2, new Date('2026-12-05T12:00:00.000Z'));
      const lastEval = db2.prepare("SELECT value FROM board_meta WHERE key = 'validator_retainer_last_evaluated'").get();
      check('retainer disabled: first call pays nothing and does not initialise', init === false && lastEval === undefined, `lastEvaluated=${lastEval?.value}`);
    } finally {
      db2.close();
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    await c.kill();
  }
}

console.log(failures === 0 ? `\nE2E #80 VALIDATOR REFORM: ALL ${checks} PASS` : `\nE2E #80 VALIDATOR REFORM: ${failures}/${checks} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
