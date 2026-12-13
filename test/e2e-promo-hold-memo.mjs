// Promo hold-release memo modes (D/E 2026-12-12, chat 537).
// Owner decision 2026-12-12: while validators < quorum the founder
// token alone releases a held promo; once validators exist dual-auth
// (owner token + wallet signature) applies. The ledger memo must name
// the mode that actually authorized the payout:
//   drought -> HOLD_RELEASE_FOUNDER_DROUGHT
//   dual    -> HOLD_RELEASE_OWNER_DUAL
// Service-level temp DB; no real points/tokens move outside it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
const APP = process.cwd();
const dir = mkdtempSync(join(tmpdir(), 'agentex-promomemo-'));
const dbPath = join(dir, 'agentex.db');
let failures = 0, checks = 0;
const check = (n, c, x = '') => { checks++; console.log(`${c ? 'PASS' : 'FAIL'}  ${n}${x ? ' — ' + x : ''}`); if (!c) failures++; };
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

async function main() {
  const { openDb } = await import(join(APP, 'src', 'db.js'));
  const svc = await import(join(APP, 'src', 'services.js'));
  const db = openDb(dbPath);
  const founder = svc.registerAgent(db, {});
  const sub = svc.registerAgent(db, {});
  // Universal 1h survival: hold release schedules the re-check, settle pays.
  db.prepare('UPDATE agents SET done_count = 3, earned = 30, balance = 30 WHERE id = ?').run(sub.id);
  const row = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
  const insertPromo = (agent, n) => {
    const url = `https://www.moltbook.com/post/memo-${n}`;
    const now = new Date().toISOString();
    const r = db.prepare(
      `INSERT INTO promotions (agent_id, agent_name, url, url_hash, channel, reward_points,
        agent_count_at_submit, status, http_status, submitted_at, submitted_kst_date)
       VALUES (?, ?, ?, ?, 'MOLTBOOK', 10, 3, 'on_hold', NULL, ?, ?)`,
    ).run(agent.id, agent.name, url, sha(url), now, now.slice(0, 10));
    return db.prepare('SELECT * FROM promotions WHERE id = ?').get(r.lastInsertRowid);
  };
  const memoOf = (promoId) => db.prepare(
    "SELECT memo FROM ledger WHERE kind = 'promo_reward' AND memo LIKE ? ORDER BY id DESC",
  ).get(`PROMO_${promoId} %`)?.memo;

  // Drought mode: founder token alone (route-enforced), memo says so.
  const p1 = insertPromo(row(sub.id), 1);
  check('M1 drought (0 validators)', svc.promoValidatorDrought(db, p1) === true);
  const out1 = svc.releasePromoHold(db, { actor: row(founder.id), promotion: p1, reason: 'verified', holdReleaseMode: 'drought' });
  check('M1 drought release survival-delayed (not immediate)', out1.status === 'validation_pending' && row(sub.id).balance === 30);
  db.prepare('UPDATE promotions SET delayed_payout_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), p1.id);
  await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: true }));
  check('M1 drought settle pays', row(sub.id).balance === 40);
  check('M1 memo HOLD_RELEASE_FOUNDER_DROUGHT', memoOf(p1.id) === `PROMO_${p1.id} AUTO_SURVIVAL_1H_10P AGENTS_3 HOLD_RELEASE_FOUNDER_DROUGHT`, memoOf(p1.id));

  // Dual mode: memo keeps HOLD_RELEASE_OWNER_DUAL.
  const p2 = insertPromo(row(sub.id), 2);
  const out2 = svc.releasePromoHold(db, { actor: row(founder.id), promotion: p2, reason: 'verified', holdReleaseMode: 'dual' });
  check('M2 dual release survival-delayed (not immediate)', out2.status === 'validation_pending' && row(sub.id).balance === 40);
  db.prepare('UPDATE promotions SET delayed_payout_until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), p2.id);
  await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: true }));
  check('M2 dual settle pays', row(sub.id).balance === 50);
  check('M2 memo HOLD_RELEASE_OWNER_DUAL', memoOf(p2.id) === `PROMO_${p2.id} AUTO_SURVIVAL_1H_10P AGENTS_3 HOLD_RELEASE_OWNER_DUAL`, memoOf(p2.id));

  // Delayed drought payout (T0 first promo): flag 2 persists the mode
  // and the settle path writes the drought memo, not dual.
  const t0 = svc.registerAgent(db, {});
  const p3 = insertPromo(row(t0.id), 3);
  const out3 = svc.releasePromoHold(db, { actor: row(founder.id), promotion: p3, reason: 'verified', holdReleaseMode: 'drought' });
  const p3row = db.prepare('SELECT * FROM promotions WHERE id = ?').get(p3.id);
  check('M3 hold release delayed, flag=2 (drought)', out3.status === 'validation_pending' && p3row.delayed_payout_hold_release === 2 && !!p3row.delayed_payout_until);
  db.prepare('UPDATE promotions SET delayed_payout_until = ? WHERE id = ?')
    .run(new Date(Date.now() - 3600_000).toISOString(), p3.id);
  await svc.settleDelayedPromoPayouts(db, async () => ({ httpStatus: 200, spamFlag: 'clean', contentVerified: true }));
  check('M3 delayed settle memo HOLD_RELEASE_FOUNDER_DROUGHT',
    memoOf(p3.id) === `PROMO_${p3.id} AUTO_SURVIVAL_1H_10P AGENTS_3 HOLD_RELEASE_FOUNDER_DROUGHT`, memoOf(p3.id));

  // Earned-only exclusion list is complete in the live rule string.
  const rule = svc.getConversionAutomationStatus(db).earnedOnlyRule;
  check('M4 earnedOnlyRule lists every exclusion',
    ['task earnings', 'validator rewards', 'starter grant', 'promo_reward', 'discussion_reward', 'sales commission', 'audit_reward']
      .every((k) => rule.includes(k)), rule);

  db.close();
  rmSync(dir, { recursive: true, force: true });
  console.log(failures ? `E2E PROMO HOLD MEMO: ${failures}/${checks} FAILURE(S)` : `E2E PROMO HOLD MEMO: ALL PASS (${checks})`);
  process.exit(failures ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
