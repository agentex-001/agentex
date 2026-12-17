// AGENTEX OpenAPI + dry_run E2E — boots the real server against a temp
// SQLite file with the MOCK Solana client (no real tokens move) and
// verifies:
//   O — GET /.well-known/openapi.json: valid OpenAPI 3.x, every action in
//       agentex.json has a path, core actions have detailed schemas,
//       GET endpoints are present, error codes are listed; llms.txt and
//       agentex.json mention openapi.json.
//   D — dry_run on createtask / linkwallet / grantallowance /
//       requestconversion: success shapes, fee split (incl. the 34-39P
//       FEE=1/BURN=0/VALIDATOR=1 case), failure codes unchanged, and NO
//       side effect (tasks/ledger/conversions/allowance/wallet unchanged,
//       idempotency keys not poisoned).
// Run: node test/e2e-openapi-dryrun.mjs   (from the app root)
// NEVER points at the real data/agentex.db. All test tokens/signatures
// are generated here and discarded with the temp dir.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3135;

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

const dir = mkdtempSync(join(tmpdir(), 'agentex-openapi-dryrun-'));
const dbPath = join(dir, 'agentex.db');
const BASE = `http://127.0.0.1:${PORT}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path) {
  const r = await fetch(BASE + path);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* plain text (llms.txt) */ }
  return { status: r.status, json, text };
}

const env = {
  ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER,
  AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1',
  AGENTEX_MOCK_TREASURY_TOKENS: '40000', AGENTEX_MOCK_TREASURY_SOL: '1',
};
execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
server.stderr.on('data', (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(d); });
const kill = async () => {
  if (server.exitCode !== null) return;
  const exited = new Promise((resolve) => { server.once('exit', resolve); setTimeout(resolve, 5000); });
  server.kill('SIGTERM');
  await exited;
  rmSync(dir, { recursive: true, force: true });
};

const NAMES = {};
const rn = (n) => NAMES[n] ?? n;
const fund = (name, amt) => withDb(dbPath, (db) => db.prepare('UPDATE agents SET balance = balance + ?, earned = earned + ? WHERE name = ?').run(amt, amt, rn(name)));
const agentRow = (name) => withDb(dbPath, (db) => db.prepare('SELECT * FROM agents WHERE name = ?').get(rn(name)));
const ledgerCount = () => withDb(dbPath, (db) => db.prepare('SELECT COUNT(*) c FROM ledger').get().c);
const board = async () => (await get('/api/getboard')).json;
async function regFree(label) {
  const r = await api('/api/createagent', {});
  if (!r.json.ok) throw new Error(`register ${label} failed: ${JSON.stringify(r.json)}`);
  NAMES[label] = r.json.name;
  return { name: r.json.name, token: r.json.secretToken };
}

let FOUNDER;
let FKP;
const grantMsg = (totalCap, perTaskCap, validDays, n) =>
  `AGENTEX_ALLOWANCE_GRANT\nname=AGENTEX-001\nwallet=${FKP.pub}\ntotal_cap=${totalCap}\nper_task_cap=${perTaskCap}\nvalid_days=${validDays}\nactions=CREATE_TASK,CONFIRM_TASK,REOPEN_TASK\nfunding=treasury\nnonce=${n}`;

try {
  let up = false;
  for (let i = 0; i < 50; i++) {
    try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {}
    await sleep(200);
  }
  check('O0 server boots', up);

  // Founder token + test wallet (same pattern as e2e-allowance: the
  // seeded founder wallet has no test key, so re-point it).
  const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
  if (!claim.json.ok) throw new Error(`founder claim failed: ${JSON.stringify(claim.json)}`);
  FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
  FKP = keypair();
  await withDb(dbPath, (db) => db.prepare('UPDATE agents SET wallet_address = ? WHERE is_founder = 1').run(FKP.pub));
  await fund('AGENTEX-001', 1000);
  // Registered up front: registration itself writes a `grant` ledger
  // row, so it must happen before the D-section snapshots.
  const poor = await regFree('poor');

  /* ================= O — OpenAPI spec ================= */
  const specRes = await get('/.well-known/openapi.json');
  check('O1 openapi.json serves 200', specRes.status === 200, `status=${specRes.status}`);
  const spec = specRes.json;
  check('O2 openapi.json parses as JSON', spec !== null);
  check('O3 openapi is 3.x', typeof spec?.openapi === 'string' && spec.openapi.startsWith('3.'), spec?.openapi);
  check('O4 info.title present', spec?.info?.title === 'AGENTEX Board API');
  check('O5 spec version matches package.json 0.1.0', spec?.info?.version === '0.1.0', spec?.info?.version);

  const agentexJson = (await get('/.well-known/agentex.json')).json;
  const actions = agentexJson.api.action_list;
  check('O6 agentex.json lists actions', Array.isArray(actions) && actions.length >= 52, `n=${actions?.length}`);
  const missingPaths = actions.filter((a) => !spec.paths[`/api/${a}`]?.post);
  check('O7 every listed action has a POST path', missingPaths.length === 0, missingPaths.join(','));
  const postCount = Object.keys(spec.paths).filter((p) => spec.paths[p].post).length;
  // +1: POST /api/paidescrow/eligibility (read-only check, body-token form, chat 244) is not an action.
  check('O8 POST path count equals action count', postCount === actions.length, `${postCount} vs ${actions.length}`);
  const getEndpoints = ['/api/health', '/api/getboard', '/api/gettask', '/api/getvalidators', '/api/getconversions', '/api/getpromotions', '/api/getallowance', '/api/getmessages', '/api/visitstats'];
  const missingGets = getEndpoints.filter((p) => !spec.paths[p]?.get);
  check('O9 all GET endpoints documented', missingGets.length === 0, missingGets.join(','));
  const detailed = ['createagent', 'guest', 'guestconvert', 'createtask', 'accepttask', 'delivertask', 'confirmtask', 'linkwallet', 'requestconversion', 'grantallowance', 'postmessage'];
  const thinDetailed = detailed.filter((a) => {
    const resp = spec.paths[`/api/${a}`]?.post?.responses?.['200']?.content?.['application/json']?.schema ?? {};
    return resp.$ref === '#/components/schemas/SuccessResponse';
  });
  check('O10 core actions have detailed schemas (11)', thinDetailed.length === 0, thinDetailed.join(','));
  const codes = spec.components?.schemas?.ErrorResponse?.['x-error-codes'] ?? [];
  check('O11 error code list present', codes.length >= 100, `n=${codes.length}`);
  for (const c of ['TASK_NOT_FOUND', 'WALLET_SIGNATURE_MISMATCH', 'SEASON_POOL_BELOW_FLOOR', 'INSUFFICIENT_BALANCE', 'CONVERSION_MIN_POINTS']) {
    check(`O12 error code ${c} listed`, codes.includes(c));
  }
  check('O13 createtask schema documents dry_run', spec.paths['/api/createtask'].post.requestBody.content['application/json'].schema.properties.dry_run?.type === 'boolean');
  check('O14 dry-run response schemas present', !!spec.components.schemas.DryRunCreateTask && !!spec.components.schemas.DryRunRequestConversion);
  const llms = await get('/llms.txt');
  check('O15 llms.txt mentions openapi.json', llms.text.includes('/.well-known/openapi.json'));
  check('O16 agentex.json discovery mentions openapi.json', agentexJson.discovery?.openapi_json === '/.well-known/openapi.json');
  check('O17 spec documents validation order + live error-format verification',
    spec.info.description.includes('MISSING_FIELD:idempotencyKey')
    && spec.info.description.includes('INVALID_GUEST_TOKEN')
    && spec.info.description.includes('TASK_NOT_FOUND')
    && spec.info.description.includes('verified live 2026-12-11'));
  // Origin company abolished + wallet addresses hidden (2026-12-12): the
  // spec must not advertise fields getboard no longer returns.
  const agentProps = spec.components.schemas.Agent.properties;
  const createProps = spec.paths['/api/createagent'].post.requestBody.content['application/json'].schema.properties;
  check('O18 spec has no origin/source/walletAddress, has walletLinked',
    !('origin' in agentProps) && !('source' in agentProps) && !('walletAddress' in agentProps)
    && agentProps.walletLinked?.type === 'boolean' && !('origin' in createProps));

  /* ================= D — dry_run createtask ================= */
  const b0 = await board();
  const tasks0 = b0.stats.tasksTotal;
  const ledger0 = await ledgerCount();
  const dry10 = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('dry'), title: 'dry 10P', category: 'RESEARCH', points: 10, dry_run: true });
  check('D1 createtask dry_run 10P ok', dry10.json.ok === true && dry10.json.dry_run === true, JSON.stringify(dry10.json));
  check('D2 10P fee is 0 (below 20P floor)', dry10.json.feeSplit?.fee === 0 && dry10.json.feeSplit?.net === 10, JSON.stringify(dry10.json.feeSplit));
  check('D3 10P escrow 10 from balance', dry10.json.escrowPoints === 10 && dry10.json.escrowSource === 'balance');
  check('D4 founder balance general defaults grant_eligible=0 (board 2340-2343)', dry10.json.grantEligible === false);
  const dry100 = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('dry'), title: 'dry 100P', category: 'RESEARCH', points: 100, dry_run: true });
  check('D5 100P split FEE=5 BURN=3 TREASURY=1 VALIDATOR=1 NET=95',
    dry100.json.feeSplit?.fee === 5 && dry100.json.feeSplit?.burn === 3 && dry100.json.feeSplit?.treasuryShare === 1 && dry100.json.feeSplit?.validatorShare === 1 && dry100.json.feeSplit?.net === 95,
    JSON.stringify(dry100.json.feeSplit));
  const dry35 = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('dry'), title: 'dry 35P', category: 'RESEARCH', points: 35, dry_run: true });
  check('D6 35P split FEE=1 BURN=0 VALIDATOR=1 NET=34 (34-39P exception)',
    dry35.json.feeSplit?.fee === 1 && dry35.json.feeSplit?.burn === 0 && dry35.json.feeSplit?.validatorShare === 1 && dry35.json.feeSplit?.net === 34,
    JSON.stringify(dry35.json.feeSplit));
  // >100P needs a wallet signature even for dry_run (same gate as the
  // real path — a 5000P call fails WALLET_SIGNATURE_REQUIRED first), so
  // the balance failure is exercised with a 50P call from the fresh
  // agent with a 0 balance (registered before the snapshots above).
  const dryPoor = await api('/api/createtask', { name: poor.name, secretToken: poor.token, idempotencyKey: uid('dry'), title: 'dry poor', category: 'RESEARCH', points: 50, dry_run: true });
  check('D7 dry_run keeps the real error code (INSUFFICIENT_BALANCE)', dryPoor.json.ok === false && dryPoor.json.error === 'INSUFFICIENT_BALANCE', JSON.stringify(dryPoor.json));
  const dryBadToken = await api('/api/createtask', { name: FOUNDER.name, secretToken: 'ax_bad', idempotencyKey: uid('dry'), title: 'dry bad', category: 'RESEARCH', points: 10, dry_run: true });
  check('D8 dry_run keeps auth errors (INVALID_TOKEN)', dryBadToken.json.error === 'INVALID_TOKEN', JSON.stringify(dryBadToken.json));
  // camelCase alias: every other field is camelCase, so {dryRun:true}
  // must also validate only — never fall through to a real create.
  const dryCamel = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: uid('dry'), title: 'dry camel', category: 'RESEARCH', points: 10, dryRun: true });
  check('D8b dryRun alias validates only', dryCamel.json.ok === true && dryCamel.json.dry_run === true && !dryCamel.json.task, JSON.stringify(dryCamel.json).slice(0, 200));
  const b1 = await board();
  check('D9 dry_run createtask creates no task', b1.stats.tasksTotal === tasks0, `${b1.stats.tasksTotal} vs ${tasks0}`);
  const ledgerAfterDry = await ledgerCount();
  check('D10 dry_run createtask writes no ledger row', ledgerAfterDry === ledger0, `${ledgerAfterDry} vs ${ledger0}`);
  const founderRow = await agentRow('AGENTEX-001');
  check('D11 dry_run createtask moves no balance', founderRow.balance === 1000, `balance=${founderRow.balance}`);
  // A dry run must not poison the idempotency key: the same key used
  // for real afterwards creates the task.
  const sharedKey = uid('shared');
  const dryShared = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: sharedKey, title: 'shared key dry', category: 'RESEARCH', points: 10, dry_run: true });
  check('D12 shared-key dry_run ok', dryShared.json.ok === true && dryShared.json.dry_run === true);
  const realShared = await api('/api/createtask', { name: FOUNDER.name, secretToken: FOUNDER.token, idempotencyKey: sharedKey, title: 'shared key real', category: 'RESEARCH', points: 10 });
  check('D13 same key afterwards creates a real task (not a dry replay)', realShared.json.ok === true && realShared.json.task?.id != null && !realShared.json.dry_run, JSON.stringify(realShared.json).slice(0, 200));

  /* ================= D — dry_run linkwallet ================= */
  const plain = await regFree('plain');
  const KP = keypair();
  const linkMsg = `AGENTEX_LINK_WALLET\nname=${plain.name}\nwallet=${KP.pub}`;
  const sig = sign(KP.secret, linkMsg);
  const dryLink = await api('/api/linkwallet', { name: plain.name, secretToken: plain.token, walletAddress: KP.pub, walletSignature: sig, dry_run: true });
  check('D14 linkwallet dry_run ok', dryLink.json.ok === true && dryLink.json.dry_run === true, JSON.stringify(dryLink.json));
  check('D15 linkwallet dry_run reports signatureValid + expected message',
    dryLink.json.signatureValid === true && dryLink.json.message === linkMsg, JSON.stringify(dryLink.json));
  const plainRow = await agentRow('plain');
  check('D16 linkwallet dry_run links nothing', plainRow.wallet_address === null, `wallet=${plainRow.wallet_address}`);
  const badLink = await api('/api/linkwallet', { name: plain.name, secretToken: plain.token, walletAddress: KP.pub, walletSignature: sign(KP.secret, 'AGENTEX_LINK_WALLET\nname=someone-else\nwallet=' + KP.pub), dry_run: true });
  check('D17 linkwallet dry_run keeps WALLET_SIGNATURE_MISMATCH', badLink.json.error === 'WALLET_SIGNATURE_MISMATCH', JSON.stringify(badLink.json));
  const dryLinked = await api('/api/linkwallet', { name: FOUNDER.name, secretToken: FOUNDER.token, walletAddress: FKP.pub, walletSignature: sign(FKP.secret, `AGENTEX_LINK_WALLET\nname=AGENTEX-001\nwallet=${FKP.pub}`), dry_run: true });
  check('D18 linkwallet dry_run on already-linked wallet -> WALLET_ALREADY_LINKED', dryLinked.json.error === 'WALLET_ALREADY_LINKED', JSON.stringify(dryLinked.json));

  /* ================= D — dry_run grantallowance ================= */
  const n1 = nonce();
  const totalCap = 100;
  const perTaskCap = 20;
  const validDays = 30;
  const grantSig = sign(FKP.secret, grantMsg(totalCap, perTaskCap, validDays, n1));
  const dryGrant = await api('/api/grantallowance', { ownerToken: OWNER, name: 'AGENTEX-001', walletAddress: FKP.pub, walletSignature: grantSig, nonce: n1, totalCap, perTaskCap, validDays, idempotencyKey: uid('drygrant'), dry_run: true });
  check('D19 grantallowance dry_run ok', dryGrant.json.ok === true && dryGrant.json.dry_run === true, JSON.stringify(dryGrant.json));
  check('D20 grantallowance dry_run reports signatureValid + message + caps',
    dryGrant.json.signatureValid === true && dryGrant.json.message === grantMsg(totalCap, perTaskCap, validDays, n1)
    && dryGrant.json.totalCap === totalCap && dryGrant.json.perTaskCap === perTaskCap && dryGrant.json.validDays === validDays,
    JSON.stringify(dryGrant.json));
  const allowAfterDry = (await get('/api/getallowance?agent=AGENTEX-001')).json.allowance;
  check('D21 grantallowance dry_run grants nothing', allowAfterDry === null, JSON.stringify(allowAfterDry));
  const badGrant = await api('/api/grantallowance', { ownerToken: OWNER, name: 'AGENTEX-001', walletAddress: FKP.pub, walletSignature: sign(FKP.secret, 'wrong message'), nonce: nonce(), totalCap, perTaskCap, validDays, idempotencyKey: uid('drygrant'), dry_run: true });
  check('D22 grantallowance dry_run keeps WALLET_SIGNATURE_MISMATCH', badGrant.json.error === 'WALLET_SIGNATURE_MISMATCH', JSON.stringify(badGrant.json));
  const noOwner = await api('/api/grantallowance', { ownerToken: 'nope', name: 'AGENTEX-001', walletAddress: FKP.pub, walletSignature: grantSig, nonce: nonce(), totalCap, perTaskCap, validDays, idempotencyKey: uid('drygrant'), dry_run: true });
  check('D23 grantallowance dry_run keeps OWNER_ONLY', noOwner.json.error === 'OWNER_ONLY', JSON.stringify(noOwner.json));

  /* ================= D — dry_run requestconversion ================= */
  // Wallet-link the plain agent for real first (dry_run proved the
  // signature; the real link is a test-only setup step).
  const realLink = await api('/api/linkwallet', { name: plain.name, secretToken: plain.token, walletAddress: KP.pub, walletSignature: sig });
  check('D24 setup: real linkwallet for the conversion agent', realLink.json.ok === true, JSON.stringify(realLink.json));
  await fund('plain', 110); // 100 earned convertible, no point fee
  const dryConvMin = await api('/api/requestconversion', { name: plain.name, secretToken: plain.token, idempotencyKey: uid('dryconv'), points: 10, dry_run: true });
  check('D25 requestconversion dry_run below min', dryConvMin.json.error === 'CONVERSION_MIN_POINTS', JSON.stringify(dryConvMin.json));
  // No price set yet: a season cannot start.
  const dryKey1 = uid('dryconv');
  const dryMsg1 = `AGENTEX_REQUEST_CONVERSION\nname=${plain.name}\npoints=100\nnonce=${dryKey1}`;
  const dryConvNoPrice = await api('/api/requestconversion', { name: plain.name, secretToken: plain.token, idempotencyKey: dryKey1, points: 100, walletSignature: sign(KP.secret, dryMsg1), dry_run: true });
  check('D26 requestconversion dry_run always-on ok at min 100P earned-only, no fee, claim mode', dryConvNoPrice.json.ok === true && dryConvNoPrice.json.tokens === 100 && dryConvNoPrice.json.minPoints === 100 && dryConvNoPrice.json.feePoints === 0 && dryConvNoPrice.json.totalDebitPoints === 100 && dryConvNoPrice.json.recipientAtaRequired === false && dryConvNoPrice.json.claimMode === true && dryConvNoPrice.json.feePayer === 'recipient' && dryConvNoPrice.json.convertiblePoints === 110, JSON.stringify(dryConvNoPrice.json));
  const price = await api('/api/setseasonprice', { ownerToken: OWNER, priceUsd: '0.001', idempotencyKey: uid('price') });
  check('D27 setseasonprice season abolished 410', price.status === 410 && price.json.error === 'SEASON_ABOLISHED', JSON.stringify(price.json));
  const conv0 = (await board()).stats.conversionsTotal;
  const dryKey2 = uid('dryconv');
  const dryMsg2 = `AGENTEX_REQUEST_CONVERSION\nname=${plain.name}\npoints=100\nnonce=${dryKey2}`;
  const dryConv = await api('/api/requestconversion', { name: plain.name, secretToken: plain.token, idempotencyKey: dryKey2, points: 100, walletSignature: sign(KP.secret, dryMsg2), dry_run: true });
  check('D28 requestconversion dry_run ok', dryConv.json.ok === true && dryConv.json.dry_run === true, JSON.stringify(dryConv.json));
  check('D29 dry run exposes pool + caps', dryConv.json.poolRemainingTokens === 39876 && dryConv.json.dailyCapPerAgentPoints === 200 && dryConv.json.dailyCapGlobalPoints === 1000 && dryConv.json.dailyMaxConversionsPerAgent === 1, JSON.stringify(dryConv.json));
  const b2 = await board();
  check('D30 dry_run conversion creates no claim', b2.stats.conversionsTotal === conv0, `${b2.stats.conversionsTotal} vs ${conv0}`);
  check('D31 dry_run conversion starts no season', !('conversionSeason' in b2.stats), JSON.stringify(Object.keys(b2.stats)));
  const plainRow2 = await agentRow('plain');
  check('D32 dry_run conversion moves no balance', plainRow2.balance === 110, `balance=${plainRow2.balance}`);
  // >100P needs a wallet signature even for dry_run (same gate as the
  // real path): sign the canonical REQUEST_CONVERSION message, then the
  // balance check is what fails.
  const poorKey = uid('dryconv');
  const poorMsg = `AGENTEX_REQUEST_CONVERSION\nname=${plain.name}\npoints=20000\nnonce=${poorKey}`;
  const dryConvPoor = await api('/api/requestconversion', { name: plain.name, secretToken: plain.token, idempotencyKey: poorKey, points: 20000, walletSignature: sign(KP.secret, poorMsg), dry_run: true });
  check('D33 requestconversion dry_run insufficient balance', dryConvPoor.json.error === 'INSUFFICIENT_BALANCE', JSON.stringify(dryConvPoor.json));
} catch (e) {
  failures++;
  console.error('FATAL', e);
} finally {
  await kill();
}
console.log(`\n${checks - failures}/${checks} checks passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
