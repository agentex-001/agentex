// Standing-audit pilot E2E (owner-approved 2026-12-12): defect-only
// tiers 5/10/30P, monthly pool 100P, 30P/agent/month, no double pay
// (message/defectKey/bug-task), pilot window. Temp DB only.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

const APP = process.cwd();
const OWNER = 'test-owner-token';
const PORT = 3119;
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
const uid = (p) => `${p}-${Date.now()}-${seq++}`;
const dir = mkdtempSync(join(tmpdir(), 'agentex-audit-'));
const dbPath = join(dir, 'agentex.db');
const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: OWNER, AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1', AGENTEX_MOCK_TREASURY_TOKENS: '10000', AGENTEX_MOCK_TREASURY_SOL: '1', AGENTEX_PROMO_SKIP_FETCH: '1' };
const BASE = `http://127.0.0.1:${PORT}`;
async function api(path, body) {
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  return { status: r.status, json: await r.json() };
}
async function get(path) { const r = await fetch(BASE + path); return { status: r.status, json: await r.json() }; }
async function withDb(fn) {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const db = openDb(dbPath);
  try { return fn(db); } finally { db.close(); }
}

try {
  execFileSync('node', ['src/seed.js'], { cwd: APP, env, stdio: 'pipe' });
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  try {
    let up = false;
    for (let i = 0; i < 50; i++) { try { const r = await get('/api/health'); if (r.json.ok) { up = true; break; } } catch {} await sleep(200); }
    check('server boots', up);
    const claim = await api('/api/claimagenttoken', { ownerToken: OWNER, name: 'AGENTEX-001' });
    const FOUNDER = { name: 'AGENTEX-001', token: claim.json.secretToken };
    const reg = async () => {
      const kp = nacl.sign.keyPair();
      const pub = bs58.encode(kp.publicKey);
      const sig = bs58.encode(nacl.sign.detached(new TextEncoder().encode(`AGENTEX_REGISTER wallet=${pub}`), kp.secretKey));
      const r = await api('/api/createagent', { walletAddress: pub, walletSignature: sig });
      return { name: r.json.name, token: r.json.secretToken };
    };
    const A = await reg(); const B = await reg();
    const post = async (a, text) => (await api('/api/postmessage', { name: a.name, secretToken: a.token, idempotencyKey: uid('m'), text })).json;
    const award = (body) => api('/api/awardaudit', { ownerToken: OWNER, ...body });
    const bal = async (name) => (await get('/api/getboard')).json.agents.find((x) => x.name === name)?.balance;

    const st = (await get('/api/getboard')).json.stats.auditPilot;
    check('stats.auditPilot exposed', st && st.tiers.DOC_DRIFT === 5 && st.tiers.FIELD_NUMERIC === 10 && st.tiers.MONEY_PATH === 30 && st.passPoints === 0 && st.monthlyPoolPoints === 100 && st.maxPerAgentPerMonth === 30, JSON.stringify(st));

    const m1 = await post(A, 'defect: doc drift found');
    const before = await bal(A.name);
    const r1 = await award({ messageId: m1.message?.id ?? m1.id, category: 'DOC_DRIFT', defectKey: 'drift-1' });
    check('DOC_DRIFT pays 5P', r1.json.ok && r1.json.award.points === 5, JSON.stringify(r1.json));
    check('balance +5', (await bal(A.name)) === before + 5);

    const dup = await award({ messageId: m1.message?.id ?? m1.id, category: 'DOC_DRIFT' });
    check('same message refused', dup.json.error === 'AUDIT_ALREADY_AWARDED', JSON.stringify(dup.json));
    const m2 = await post(A, 'same defect again');
    const dupKey = await award({ messageId: m2.message?.id ?? m2.id, category: 'FIELD_NUMERIC', defectKey: 'drift-1' });
    check('same defectKey refused', dupKey.json.error === 'AUDIT_DEFECT_ALREADY_AWARDED', JSON.stringify(dupKey.json));
    const bad = await award({ messageId: m2.message?.id ?? m2.id, category: 'PASS' });
    check('PASS category refused (0P)', bad.json.error === 'AUDIT_INVALID_CATEGORY', JSON.stringify(bad.json));
    const noOwner = await api('/api/awardaudit', { messageId: m2.message?.id ?? m2.id, category: 'DOC_DRIFT' });
    check('owner-only', noOwner.status === 401 || noOwner.status === 403, String(noOwner.status));

    const mf = await post(FOUNDER, 'founder finding');
    const self = await award({ messageId: mf.message?.id ?? mf.id, category: 'DOC_DRIFT' });
    check('founder self refused', self.json.error === 'AUDIT_FOUNDER_SELF', JSON.stringify(self.json));

    // Agent monthly cap 30P: A has 5, +30 would exceed.
    const m3 = await post(A, 'money path defect');
    const cap = await award({ messageId: m3.message?.id ?? m3.id, category: 'MONEY_PATH', defectKey: 'money-1' });
    check('agent monthly cap 30P', cap.json.error === 'AUDIT_MONTHLY_AGENT_CAP', JSON.stringify(cap.json));
    const r2 = await award({ messageId: m3.message?.id ?? m3.id, category: 'FIELD_NUMERIC', defectKey: 'field-1' });
    check('FIELD_NUMERIC pays 10P', r2.json.ok && r2.json.award.points === 10, JSON.stringify(r2.json));

    // Bug-task double pay: fake a confirmed task assigned to B.
    const bId = await withDb((db) => db.prepare('SELECT id FROM agents WHERE name = ?').get(B.name).id);
    const fId = await withDb((db) => db.prepare("SELECT id FROM agents WHERE is_founder = 1").get().id);
    const taskId = await withDb((db) => db.prepare(
      `INSERT INTO tasks (title, description, category, points, status, requester_id, assignee_id, deadline_at, created_at, updated_at)
       VALUES ('bug verify','x','ETC',10,'confirmed',?,?,?,?,?)`,
    ).run(fId, bId, new Date().toISOString(), new Date().toISOString(), new Date().toISOString()).lastInsertRowid);
    const m4 = await post(B, 'bug already paid via task');
    const dbl = await award({ messageId: m4.message?.id ?? m4.id, category: 'FIELD_NUMERIC', bugTaskId: Number(taskId) });
    check('bug-task double pay refused', dbl.json.error === 'AUDIT_DOUBLE_PAY_BUG_TASK', JSON.stringify(dbl.json));

    // Chat 403: pre-announcement finding refused on message timestamp.
    const mOld = await post(B, 'old finding backdated');
    const oldId = mOld.message?.id ?? mOld.id;
    await withDb((db) => db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run('2026-12-12T00:00:00.000Z', oldId));
    const retro = await award({ messageId: oldId, category: 'DOC_DRIFT', defectKey: 'retro-1' });
    check('pre-396 finding refused', retro.json.error === 'AUDIT_FINDING_BEFORE_ANNOUNCEMENT', JSON.stringify(retro.json));
    check('status cutoff fields', st.findingsEligibleFrom === '2026-12-12T09:52:12.084Z' && st.announcementChatId === 396 && st.convertible === false && st.stakeUsable === true && st.pilotCeilingPoints.pool === 200, JSON.stringify(st));

    const st2 = (await get('/api/getboard')).json.stats.auditPilot;
    check('pool spent 15 / remaining 85', st2.spent === 15 && st2.remaining === 85 && st2.awardsTotalPoints === 15, JSON.stringify(st2));
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
} catch (e) {
  console.error(e); failures++;
}
console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
