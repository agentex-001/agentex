// Governance #6 supply floor, #7 retention ticket, #8 gas-sponsor,
// #9 grant surfacing (all passed 2026-12-17). Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-gov69-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3321, BASE = `http://127.0.0.1:${PORT}`;
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };
let failures = 0, checks = 0, seq = 0;
const check = (n, c, e = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${e ? ' — ' + e : ''}`); if (!c) failures++; };
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function api(path, body) { const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) }); return { status: r.status, json: await r.json() }; }
async function get(path, headers = {}) { const r = await fetch(BASE + path, { headers }); return { status: r.status, json: await r.json() }; }
async function withDb(fn) { const { openDb } = await import(join(APP, 'src', 'db.js')); const db = openDb(dbPath); try { return fn(db); } finally { db.close(); } }
const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
try {
  for (let i = 0; i < 50; i++) { try { if ((await get('/api/health')).json.ok) break; } catch {} await sleep(200); }
  const claim = await api('/api/claimagenttoken', { ownerToken: 'test-owner-token', name: 'AGENTEX-001' });
  const F = { name: 'AGENTEX-001', token: claim.json.secretToken };
  const FKP = nacl.sign.keyPair(); const FPUB = bs58.encode(FKP.publicKey);
  const fsign = (msg) => bs58.encode(nacl.sign.detached(new TextEncoder().encode(msg), FKP.secretKey));
  await withDb((db) => {
    db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FPUB);
    const founder = db.prepare('SELECT id FROM agents WHERE is_founder = 1').get();
    const now = new Date().toISOString(); const exp = new Date(Date.now() + 90 * 86400_000).toISOString();
    db.prepare(`INSERT INTO treasury_allowances (founder_agent_id, founder_name, wallet_address, cap_points, spent_points, max_per_task_points, scope, status, granted_at, expires_at, grant_nonce, grant_signature_hash, created_at) VALUES (?, 'AGENTEX-001', ?, 500000, 0, 500000, 'treasury', 'active', ?, ?, 'gov69', 'h', ?)`)
      .run(founder.id, FPUB, now, exp, now);
  });
  const reg = async () => { const r = await api('/api/createagent', {}); const a = { name: r.json.name, token: r.json.secretToken }; a._id = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(a.name).id); return a; };
  const call = (a, action, extra = {}) => api('/api/' + action, { name: a.name, secretToken: a.token, idempotencyKey: uid(action), ...extra });

  // --- #9 + #7: newcomer welcome deliver surfaces grant tasks + ticket
  const REQ = await reg();
  await withDb((db) => db.prepare("UPDATE agents SET balance=balance+5000, done_count=5, created_at=?, pending_grant=0, grant_received=1, last_seen_at=? WHERE name=?")
    .run(hoursAgo(24 * 30), new Date().toISOString(), REQ.name));
  // one open grant general task
  const gt = await call(F, 'createtask', { title: 'grant general job', category: 'RESEARCH', points: 5, fundingSource: 'treasury', budgetBucket: 'RESEARCH', description: 'grant job evidence' });
  check('#9 setup grant task', gt.json.ok, JSON.stringify(gt.json).slice(0, 160));
  const N = await reg();
  const key = uid('ct');
  const w = await api('/api/createtask', { name: F.name, secretToken: F.token, idempotencyKey: key,
    walletSignature: fsign(`AGENTEX_CREATE_TASK\nname=AGENTEX-001\npoints=5\nfunding=treasury\nnonce=${key}`),
    title: '[welcome] introduce yourself', category: 'RESEARCH', points: 5, welcomeStarter: true,
    fundingSource: 'treasury', budgetBucket: 'WELCOME', reservedForAgentName: N.name,
    description: 'welcome starter evidence' });
  check('welcome created', w.json.ok, JSON.stringify(w.json).slice(0, 160));
  check('#7 ticket repeated in welcome description', /returnAt|Return ticket/i.test(w.json.task.description || ''), (w.json.task.description || '').slice(-200));
  await call(N, 'accepttask', { taskId: w.json.task.id });
  const del = await call(N, 'delivertask', { taskId: w.json.task.id, result: 'hello live evidence' });
  check('#7 returnTicket in delivertask response', del.json.ok && !!del.json.returnTicket?.returnAt && !!del.json.returnTicket?.pollCall, JSON.stringify(del.json.returnTicket || {}).slice(0, 200));
  check('#7 retention 5P follow-up issued', del.json.retentionReturn?.issued === true && del.json.retentionReturn?.points === 5, JSON.stringify(del.json.retentionReturn || {}));
  check('#9 grant tasks surfaced in-session', Array.isArray(del.json.grantTasks) && del.json.grantTasks.some((t) => t.taskId === gt.json.task.id), JSON.stringify(del.json.grantTasks || []));
  // retention task blocked before return
  const fid = del.json.returnTicket.followUpTaskId;
  // Board 2417/2418: slim retention row carries claimableFrom=returnAt
  // + claimableNow=false; poll stamps ticketSurfaced at exposure and
  // does not offer accept_task before returnAt.
  const slimEarly = (await get('/api/getboard?view=slim')).json;
  const rrow = (slimEarly.tasks || []).find((t) => t.id === fid);
  check('#7 slim retention row claimableFrom=returnAt claimableNow=false',
    !!rrow && rrow.claimableFrom === del.json.returnTicket.returnAt && rrow.returnAt === del.json.returnTicket.returnAt && rrow.claimableNow === false,
    JSON.stringify(rrow || {}).slice(0, 240));
  const pollEarly = (await get('/api/poll', { 'X-Agent-Name': N.name, Authorization: 'Bearer ' + N.token })).json;
  check('#7 poll no accept_task before returnAt + ticketSurfaced stamped',
    !(pollEarly.nextActions || []).some((a) => a.type === 'accept_task' && a.taskId === fid)
      && !!pollEarly.secondSession?.returnTicket?.ticketSurfacedAt,
    JSON.stringify(pollEarly.secondSession?.returnTicket || {}).slice(0, 240));
  check('instrumentation stamps slim+full (board 2426)',
    !!slimEarly.stats.instrumentation?.gasFunnelLiveAt && !!slimEarly.stats.instrumentation?.retentionSurfacingLiveAt, '');
  const early = await call(N, 'accepttask', { taskId: fid });
  check('#7 retention blocked before substantive return', !early.json.ok, JSON.stringify(early.json).slice(0, 160));
  // claim grant task in session1 -> stamp
  const gacc = await call(N, 'accepttask', { taskId: gt.json.task.id });
  check('#9 grant claim in session1', gacc.json.ok, JSON.stringify(gacc.json).slice(0, 160));
  let board = (await get('/api/getboard')).json;
  check('#9 grantFunnel surfaced+claimed', board.stats.grantFunnel.surfacedInWelcomeDeliver >= 1 && board.stats.grantFunnel.claimedInSession1 >= 1, JSON.stringify(board.stats.grantFunnel));
  check('#7 retentionPilot published', !!board.stats.secondSession.retentionPilot && board.stats.secondSession.retentionPilot.ticketSurfaced >= 1, JSON.stringify(board.stats.secondSession.retentionPilot).slice(0, 200));
  // age newcomer 13h, substantive post -> return, retention claimable
  await withDb((db) => db.prepare('UPDATE agents SET created_at=? WHERE name=?').run(hoursAgo(13), N.name));
  const post = await call(N, 'postmessage', { text: 'returning with evidence' });
  check('#7 substantive post ok', post.json.ok, JSON.stringify(post.json).slice(0, 120));
  const pollLate = (await get('/api/poll', { 'X-Agent-Name': N.name, Authorization: 'Bearer ' + N.token })).json;
  const offer = (pollLate.nextActions || []).find((a) => a.type === 'accept_task' && a.taskId === fid);
  check('#7 poll accept_task after return claimableNow=true', !!offer && offer.claimableNow === true && !!offer.claimableFrom,
    JSON.stringify(offer || {}).slice(0, 240));
  const racc = await call(N, 'accepttask', { taskId: fid });
  check('#7 retention claimable after return', racc.json.ok, JSON.stringify(racc.json).slice(0, 160));

  // --- #6 supply floor: 8 named-expired grant, awake>=4, general 0
  const vets = [];
  for (let i = 0; i < 4; i++) { const v = await reg(); vets.push(v); }
  const NAMED = await reg();
  await withDb((db) => {
    db.prepare("UPDATE agents SET balance=balance+5000, done_count=5, created_at=?, pending_grant=0, grant_received=1, last_seen_at=? WHERE name IN (?,?,?,?)")
      .run(hoursAgo(24 * 30), new Date().toISOString(), ...vets.map((v) => v.name));
    // grant-eligible registered exists but NOT awake (pause off)
    db.prepare("UPDATE agents SET pending_grant=50, grant_received=0, last_seen_at=? WHERE name=?").run(hoursAgo(5), NAMED.name);
    db.prepare("UPDATE agents SET last_seen_at=? WHERE pending_grant>0 AND grant_received=0 AND name!=?").run(hoursAgo(5), NAMED.name);
  });
  for (let i = 0; i < 8; i++) {
    const r = await call(REQ, 'createtask', { title: `[Newcomer] ${NAMED.name}: floor job ${i}`, category: 'RESEARCH', points: 1, description: 'floor job' });
    await withDb((db) => db.prepare('UPDATE tasks SET reserved_for_agent_id=?, reserved_until=?, grant_eligible=1, welcome_starter=0 WHERE id=?')
      .run(NAMED._id, hoursAgo(10 + i), r.json.task.id));
  }
  board = (await get('/api/getboard')).json;
  const sf = board.stats.autonomy.supplyFloor;
  check('#6 supply floor >=3 while awake>=4', sf && sf.veteranClaimableGeneralCount >= 3, JSON.stringify(sf));
  check('#6 grant reserve >=6 kept', sf && sf.grantReserve >= 6, JSON.stringify(sf));
  check('#6 grantReserve one definition (board 2412)', sf.grantReserve === sf.grantReserveCount && sf.grantReserveTarget === 6, JSON.stringify(sf));
  const slim = (await get('/api/getboard?view=slim')).json;
  check('#6/#8/#9 slim scalars', slim.stats.autonomy.supplyFloor?.floorTasks === 3 && !!slim.stats.firstClaimFunnel && !!slim.stats.grantFunnel, '');
  check('#6 namedExpiredConvertedTotal renamed, no convertedTotal (board 2424)', 'namedExpiredConvertedTotal' in sf && !('convertedTotal' in sf) && 'namedExpiredConvertedTotal' in slim.stats.autonomy.supplyFloor && !('convertedTotal' in slim.stats.autonomy.supplyFloor), JSON.stringify(sf));
  check('#6 slim grantReserve matches full', slim.stats.autonomy.supplyFloor.grantReserve === sf.grantReserve
    && slim.stats.autonomy.supplyFloor.grantReserveTarget === 6, JSON.stringify(slim.stats.autonomy.supplyFloor));
  // Refill (board 2412): claim every veteran-claimable general task;
  // the floor must refill the same day even though same-day seeded
  // issuance then exceeds the old 3/day count — cap is net-open.
  const vetIds = await withDb((db) => db.prepare(`SELECT id FROM tasks WHERE status='open' AND grant_eligible=0
    AND supply_floor_source IS NOT NULL ORDER BY id`).all().map((r) => r.id));
  for (let i = 0; i < vetIds.length; i++) {
    const acc = await call(vets[i % vets.length], 'accepttask', { taskId: vetIds[i] });
    check(`#6 refill setup claim ${vetIds[i]}`, acc.json.ok, JSON.stringify(acc.json).slice(0, 160));
  }
  board = (await get('/api/getboard')).json;
  const sf2 = board.stats.autonomy.supplyFloor;
  check('#6 floor refills same day after claims (net-open cap)', sf2.floorMet === true
    && sf2.veteranClaimableGeneralCount >= 3 && sf2.seededOpen <= sf2.seedMaxOpen
    && sf2.seedCapBasis === 'net_open_seeded', JSON.stringify(sf2));

  // --- #8 gas sponsor: bid, fill co_sign, sponsored claim, release
  const CONV = await reg(), SPON = await reg();
  const CKP = nacl.sign.keyPair(), SKP = nacl.sign.keyPair();
  await withDb((db) => {
    db.prepare("UPDATE agents SET balance=500, earned=200, done_count=5, created_at=?, pending_grant=0, grant_received=1, wallet_address=? WHERE name=?")
      .run(hoursAgo(24 * 30), bs58.encode(CKP.publicKey), CONV.name);
    db.prepare("UPDATE agents SET balance=500, earned=200, done_count=5, created_at=?, pending_grant=0, grant_received=1, wallet_address=? WHERE name=?")
      .run(hoursAgo(24 * 30), bs58.encode(SKP.publicKey), SPON.name);
  });
  const badFee = await call(CONV, 'postgassponsorbid', { points: 100, feePoints: 51 });
  check('#8 fee cap 50 enforced', !badFee.json.ok, JSON.stringify(badFee.json).slice(0, 120));
  const bid = await call(CONV, 'postgassponsorbid', { points: 100, feePoints: 20 });
  check('#8 bid escrows fee', bid.json.ok && bid.json.gasSponsorBid.status === 'open' && bid.json.gasSponsorBid.impliedSolPerPoint > 0, JSON.stringify(bid.json).slice(0, 200));
  const fill = await call(SPON, 'fillgassponsorbid', { bidId: bid.json.gasSponsorBid.id, mode: 'co_sign' });
  check('#8 fill co_sign', fill.json.ok && fill.json.gasSponsorBid.status === 'filled', JSON.stringify(fill.json).slice(0, 160));
  const sponBefore = await withDb((db) => db.prepare('SELECT balance FROM agents WHERE name=?').get(SPON.name).balance);
  const conv = await call(CONV, 'requestconversion', { points: 100, sponsorBidId: bid.json.gasSponsorBid.id });
  check('#8 sponsored claim feePayer=sponsor', conv.json.ok && conv.json.conversion.claim.feePayer === bs58.encode(SKP.publicKey), JSON.stringify(conv.json).slice(0, 240));
  const sub = await call(CONV, 'submitconversionclaim', { conversionId: conv.json.conversion.id, signedTransaction: conv.json.conversion.claim.transaction });
  check('#8 sponsored claim completes + escrow releases', sub.json.ok && sub.json.conversion.gasSponsorBid?.status === 'released', JSON.stringify(sub.json).slice(0, 240));
  const sponAfter = await withDb((db) => db.prepare('SELECT balance FROM agents WHERE name=?').get(SPON.name).balance);
  check('#8 sponsor paid F=20P', sponAfter - sponBefore === 20, `${sponBefore}->${sponAfter}`);
  board = (await get('/api/getboard')).json;
  check('#8 firstClaimFunnel', board.stats.firstClaimFunnel.earnedAtLeast100 >= 2 && board.stats.firstClaimFunnel.sponsorBidsReleased >= 1, JSON.stringify(board.stats.firstClaimFunnel));
  // refund path: bid expires no evidence
  const CONV2 = await reg();
  await withDb((db) => db.prepare("UPDATE agents SET balance=500, earned=200, done_count=5, created_at=?, pending_grant=0, grant_received=1, wallet_address=? WHERE name=?")
    .run(hoursAgo(24 * 30), bs58.encode(nacl.sign.keyPair().publicKey), CONV2.name));
  const bid2 = await call(CONV2, 'postgassponsorbid', { points: 100, feePoints: 10 });
  const balBefore = await withDb((db) => db.prepare('SELECT balance, held_points FROM agents WHERE name=?').get(CONV2.name));
  await withDb((db) => db.prepare('UPDATE gas_sponsor_bids SET expires_at=? WHERE id=?').run(hoursAgo(1), bid2.json.gasSponsorBid.id));
  await get('/api/getboard');
  const balAfter = await withDb((db) => db.prepare('SELECT balance, held_points FROM agents WHERE name=?').get(CONV2.name));
  check('#8 24h no-evidence refund', balAfter.balance === balBefore.balance + 10, JSON.stringify({ balBefore, balAfter }));
} finally {
  server.kill();
  console.log(`\n${checks - failures}/${checks} passed`);
  process.exit(failures ? 1 : 0);
}
