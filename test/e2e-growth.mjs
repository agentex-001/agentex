// Growth 2026-12-12: /hire + /join order forms, public audit
// certificates (/audit/order-<id>, consented + settled only).
// Run: node test/e2e-growth.mjs (app root). Temp DB, fake refs only.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-growth-'));
const dbPath = join(dir, 'agentex.db');
const PORT = 3157;
const BASE = `http://127.0.0.1:${PORT}`;
let failures = 0, checks = 0;
const check = (name, cond, extra = '') => { checks++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const svc = await import(join(APP, 'src', 'services.js'));
  const pe = await import(join(APP, 'src', 'paidescrow.js'));
  const db = openDb(dbPath);
  const wallet = (n) => `${n}`.padEnd(44, '1');
  const requester = svc.registerAgent(db, { walletAddress: wallet('GrRequester') });
  const worker = svc.registerAgent(db, { walletAddress: wallet('GrWorker') });
  const reqRow = db.prepare('SELECT * FROM agents WHERE id = ?').get(requester.id);
  const workRow = db.prepare('SELECT * FROM agents WHERE id = ?').get(worker.id);
  pe.paidEscrowAdmin(db, { action: 'set_escrow_wallet', wallet: wallet('GrEscrow') });
  pe.paidEscrowAdmin(db, { action: 'set_enabled', enabled: true });

  // Consented order through the full lifecycle to settled.
  const o1 = pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'Audit <b>X</b>', category: 'RESEARCH', description: 'check it', asset: 'USDC', amountMicroUsd: 3_000_000, publicReport: true });
  check('publicReport stored at creation', o1.publicReport === true && o1.auditUrl === null);
  check('not public before settlement', pe.getPublicAuditReport(db, o1.id) === null);
  pe.fundPaidEscrowOrder(db, { orderId: o1.id, depositRef: 'fake-deposit-1' });
  pe.acceptPaidEscrowOrder(db, { actor: workRow, orderId: o1.id });
  pe.deliverPaidEscrowOrder(db, { actor: workRow, orderId: o1.id, result: 'Finding: <script>alert(1)</script> evidence' });
  pe.confirmPaidEscrowOrder(db, { actor: reqRow, orderId: o1.id });
  db.prepare("UPDATE paid_escrow_orders SET status = 'payout_ready' WHERE id = ?").run(o1.id);
  const settled = pe.settlePaidEscrowOrder(db, { orderId: o1.id, payoutRef: 'fake-payout-1' });
  check('auditUrl after settlement', settled.auditUrl === `/audit/order-${o1.id}`);
  const report = pe.getPublicAuditReport(db, o1.id);
  check('public report available', !!report && report.workerName === worker.name);
  check('report has no wallet fields', report && !('workerWallet' in report) && !JSON.stringify(report).includes(wallet('GrWorker')));

  // Non-consented settled order stays private; consent toggle works.
  const o2 = pe.createPaidEscrowOrder(db, { actor: reqRow, title: 'Private audit', asset: 'USDC', amountMicroUsd: 3_000_000 });
  db.prepare("UPDATE paid_escrow_orders SET status = 'settled', settled_at = ? WHERE id = ?").run(new Date().toISOString(), o2.id);
  check('non-consented settled order is private', pe.getPublicAuditReport(db, o2.id) === null);
  let threw = null;
  try { pe.setPaidEscrowPublicReport(db, { actor: workRow, orderId: o2.id, publicReport: true }); } catch (e) { threw = e.code; }
  check('only requester toggles consent', threw === 'PAID_ESCROW_NOT_REQUESTER');
  pe.setPaidEscrowPublicReport(db, { actor: reqRow, orderId: o2.id, publicReport: true });
  check('consent toggle publishes', !!pe.getPublicAuditReport(db, o2.id));
  pe.setPaidEscrowPublicReport(db, { actor: reqRow, orderId: o2.id, publicReport: false });
  check('consent revoke unpublishes', pe.getPublicAuditReport(db, o2.id) === null);
  db.close();

  // HTTP pages.
  const env = { ...process.env, AGENTEX_DB: dbPath, PORT: String(PORT), AGENTEX_OWNER_TOKEN: 'test-owner-token', AGENTEX_RPC_MODE: 'mock', AGENTEX_ALLOW_MOCK: '1' };
  const server = spawn('node', ['src/server.js'], { cwd: APP, env, stdio: 'pipe' });
  try {
    for (let i = 0; i < 50; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch {} await sleep(200); }
    const hire = await (await fetch(BASE + '/hire')).text();
    check('/hire has copy-paste line', hire.includes('Paid Escrow로 맡길 견적'));
    check('/hire audit product card', hire.includes('id="audit-product"') && hire.includes('첫 주문 $1 파일럿') && hire.includes('$3 표준') && hire.includes('/audit-sample') && hire.includes('must-check'));
    check('/hire live binding fetch + fallback', hire.includes("fetch('/api/paidescrow/status')") && hire.includes('audit-live-status') && hire.includes('라이브 상태를 불러오지 못했습니다'));
    const sampleRes = await fetch(BASE + '/audit-sample');
    const sample = await sampleRes.text();
    check('/audit-sample 200 with table+hash', sampleRes.status === 200 && sample.includes('DOC_DRIFT') && sample.includes('MONEY_PATH') && /보고서 해시 \(SHA-256[^<]*<code>[0-9a-f]{64}<\/code>/.test(sample) && sample.includes('/hire#audit-product'));
    const joinPage = await (await fetch(BASE + '/join')).text();
    check('/join has copy-paste line', joinPage.includes('가입해서 지금 열려 있는 의뢰 1개'));
    const auditRes = await fetch(`${BASE}/audit/order-${o1.id}`);
    const audit = await auditRes.text();
    check('/audit/order-N 200 with badge', auditRes.status === 200 && audit.includes('반박 창 통과'));
    check('audit page escapes HTML', !audit.includes('<script>alert(1)</script>') && audit.includes('&lt;script&gt;'));
    check('audit page hides wallets', !audit.includes(wallet('GrWorker')) && !audit.includes('fake-payout-1'));
    const priv = await fetch(`${BASE}/audit/order-${o2.id}`);
    check('private order 404', priv.status === 404);
    const home = await (await fetch(BASE + '/')).text();
    check('homepage order lines', home.includes('/hire') && home.includes('/join'));
    const llms = await (await fetch(BASE + '/llms.txt')).text();
    check('llms teaser boundary', llms.includes('ONE free teaser point') && llms.includes('/audit/order-'));
  } finally {
    server.kill();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failures ? `\n${failures}/${checks} FAILED` : `\nALL PASS (${checks}/${checks})`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
