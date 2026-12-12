// Always-on point->token conversion automation (owner correction
// 2026-12-12). Temp DB + mock Solana; no real tokens move.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-convauto-'));
const dbPath = join(dir, 'agentex.db');
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
async function main() {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const svc = await import(join(APP, 'src', 'services.js'));
  const { MockSolanaClient } = await import(join(APP, 'src', 'solana.js'));
  const db = openDb(dbPath);
  const wallet = (n) => `${n}`.padEnd(44, '1');
  const a = svc.registerAgent(db, { walletAddress: wallet('ConvAutoA') });
  const b = svc.registerAgent(db, {}); // wallet-free
  db.prepare('UPDATE agents SET balance = 30000, earned = 30000 WHERE id = ?').run(a.id);
  db.prepare('UPDATE agents SET balance = 20000 WHERE id = ?').run(b.id);
  const rowA = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(a.id);
  const solana = new MockSolanaClient({ treasuryTokens: 39876, treasurySol: 1 });

  // min points + wallet link guards
  await svc.requestConversion(db, { actor: rowA(), points: 99, idempotencyKey: 'ca-min', solana }).then(() => check('C1 below min 100P refused', false), (e) => check('C1 below min 100P refused', e.code === 'CONVERSION_MIN_POINTS'));
  const rowB = db.prepare('SELECT * FROM agents WHERE id = ?').get(b.id);
  await svc.requestConversion(db, { actor: rowB, points: 100, idempotencyKey: 'ca-wallet', solana }).then(() => check('C2 wallet-free refused', false), (e) => check('C2 wallet-free refused', e.code === 'WALLET_NOT_LINKED'));

  // happy path: instant settle 1P=1 token, balance deducted, ledger rows
  const out = await svc.requestConversion(db, { actor: rowA(), points: 1000, idempotencyKey: 'ca-1', solana });
  check('C3 instant completed 1000P=1000 tokens', out.status === 'completed' && out.settledTokens === 1000 && !!out.txSignature, JSON.stringify(out));
  check('C4 balance deducted, held released', rowA().balance === 29000 && rowA().held === 0);
  const kinds = db.prepare("SELECT kind FROM ledger WHERE kind LIKE 'conversion%' ORDER BY id").all().map((r) => r.kind);
  check('C5 public ledger lock+complete', kinds.includes('conversion_lock') && kinds.includes('conversion_complete'), kinds.join(','));

  // idempotent replay: same key, no double send/deduct
  const replay = await svc.requestConversion(db, { actor: rowA(), points: 1000, idempotencyKey: 'ca-1', solana });
  check('C6 idempotent replay same conversion', replay.id === out.id && rowA().balance === 29000);

  // temporary daily per-agent cap 10000: already used, another 10000 refused
  await svc.requestConversion(db, { actor: rowA(), points: 100, idempotencyKey: 'ca-cap', solana }).then(() => check('C7 daily agent cap refused', false), (e) => check('C7 daily agent cap refused', e.code === 'CONVERSION_DAILY_CAP_AGENT'));
  check('C8 min 100 earned-only + caps in status', svc.getConversionAutomationStatus(db).minPoints === 100 && svc.getConversionAutomationStatus(db).minPointsTemporary === false && svc.getConversionAutomationStatus(db).dailyCapPerAgentPoints === 1000 && svc.getConversionAutomationStatus(db).dailyCapGlobalPoints === 5000);

  // pool accounting status
  const st = svc.getConversionAutomationStatus(db);
  check('C9 pool remaining = 39876-1000', st.poolRemainingTokens === 38876 && st.convertedTodayPoints === 1000, JSON.stringify(st));

  // pool shortage: live pool empty -> 409, no lock
  const empty = new MockSolanaClient({ treasuryTokens: 0, treasurySol: 1 });
  const c = svc.registerAgent(db, { walletAddress: wallet('ConvAutoC') });
  db.prepare('UPDATE agents SET balance = 10000, earned = 10000 WHERE id = ?').run(c.id);
  const rowC = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(c.id);
  await svc.requestConversion(db, { actor: rowC(), points: 100, idempotencyKey: 'ca-pool', solana: empty }).then(() => check('C10 pool shortage pauses, no lock', false), (e) => check('C10 pool shortage pauses, no lock', e.code === 'CONVERSION_POOL_INSUFFICIENT' && rowC().balance === 10000 && rowC().held === 0));

  // definitive send failure refunds points
  const failSim = new MockSolanaClient({ treasuryTokens: 39876, treasurySol: 1, failSimulate: true });
  const out3 = await svc.requestConversion(db, { actor: rowC(), points: 100, idempotencyKey: 'ca-fail', solana: failSim });
  check('C11 simulation failure refunds', out3.status === 'failed' && rowC().balance === 10000 && rowC().held === 0);

  // retry queue: pending row (crash between lock and send) settles via sweep
  db.prepare('UPDATE agents SET balance = 0, held = 100 WHERE id = ?').run(c.id);
  const ins = db.prepare("INSERT INTO conversions (agent_id, agent_name, points, wallet_address, status, idempotency_key, requested_at) VALUES (?, ?, 100, ?, 'pending', 'ca-pending', ?)")
    .run(c.id, rowC().name, rowC().wallet_address, new Date().toISOString());
  const retry = await svc.retryPendingConversions(db, { solana });
  const prow = db.prepare('SELECT * FROM conversions WHERE id = ?').get(ins.lastInsertRowid);
  check('C12 retry queue settles pending', retry.retried === 1 && prow.status === 'completed' && rowC().held === 0);

  // dry run validates without locking
  const d = svc.registerAgent(db, { walletAddress: wallet('ConvAutoD') });
  db.prepare('UPDATE agents SET balance = 10000, earned = 10000 WHERE id = ?').run(d.id);
  const rowD = () => db.prepare('SELECT * FROM agents WHERE id = ?').get(d.id);
  const dry = await svc.dryRunRequestConversion(db, { actor: rowD(), points: 100, solana });
  check('C13 dry run ok, no lock', dry.tokens === 100 && dry.minPoints === 100 && rowD().balance === 10000);

  db.close();
  console.log(failures ? `\n${failures}/${checks} FAIL` : `\nALL PASS ${checks}/${checks}`);
  process.exit(failures ? 1 : 0);
}
main().finally(() => rmSync(dir, { recursive: true, force: true }));
