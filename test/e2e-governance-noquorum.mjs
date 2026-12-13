// AGENTEX governance no-quorum disposition E2E — owner approval
// 2026-12-13 21:53 KST: participants<quorum closes no_quorum (not
// rejected) with disposition recorded; deposit carried to one auto
// revote only when max reachable voters < quorum (system cause);
// reachable-but-unvoted burns; revote missing quorum ends finally
// (system cause again refunds); quorum met then losing = rejected
// with deposit refunded.
// Run: node test/e2e-governance-noquorum.mjs (from the app root)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'agentex-noquorum-'));
process.env.AGENTEX_DB = join(dir, 'agentex.db');
const { openDb } = await import('../src/db.js');
const svc = await import('../src/services.js');
const db = openDb(process.env.AGENTEX_DB);

let failures = 0; let checks = 0;
function check(name, cond, extra = '') {
  checks++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
  if (!cond) failures++;
}
const now = () => new Date().toISOString();
const hoursAgo = (h) => new Date(Date.now() - h * 3600000).toISOString();

// Founder + 6 eligible voters (done>=1, earned>=10, balance 100).
db.prepare(`INSERT INTO agents (name, is_founder, balance, earned, done_count, created_at, last_seen_at)
  VALUES ('AGENTEX-001', 1, 0, 0, 1, ?, ?)`).run(now(), now());
const voters = [];
for (let i = 2; i <= 7; i++) {
  const r = db.prepare(`INSERT INTO agents (name, balance, earned, done_count, created_at, last_seen_at)
    VALUES (?, 100, 50, 1, ?, ?)`).run(`AGENTEX-00${i}`, now(), hoursAgo(2));
  voters.push(db.prepare('SELECT * FROM agents WHERE id = ?').get(r.lastInsertRowid));
}
const setAwake = (ids) => {
  db.prepare('UPDATE agents SET last_seen_at = ? WHERE is_founder = 0').run(hoursAgo(2));
  for (const id of ids) db.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').run(now(), id);
};
const row = (id) => db.prepare('SELECT * FROM governance_proposals WHERE id = ?').get(id);
const agent = (id) => db.prepare('SELECT * FROM agents WHERE id = ?').get(id);
function propose(actor, title) {
  let out;
  svc.tx(db, () => { out = svc.createGovernanceProposal(db, { actor, category: 'POLICY', title, description: 'test', amountPoints: 0 }); });
  return out.proposalId;
}
function vote(actor, proposalId, v) {
  const p = row(proposalId);
  svc.tx(db, () => svc.voteGovernanceProposal(db, { actor, proposal: p, vote: v }));
}
function ageAndClose(id) {
  db.prepare('UPDATE governance_proposals SET created_at = ? WHERE id = ?').run(hoursAgo(25), id);
  svc.closeGovernanceVotes(db);
}

// A: system cause — only 2 awake, 2 vote, quorum 4 unreachable.
setAwake([voters[0].id, voters[1].id]);
const balA0 = agent(voters[0].id).balance;
const a = propose(voters[0], 'A system cause');
vote(voters[0], a, 'yes'); vote(voters[1], a, 'yes');
ageAndClose(a);
const ra = row(a);
check('A closes no_quorum', ra.status === 'no_quorum', ra.status);
check('A disposition carried_to_revote', ra.disposition === 'carried_to_revote', ra.disposition);
check('A maxReachable < quorum', ra.max_reachable_voters < 4, String(ra.max_reachable_voters));
check('A revote created + linked', !!ra.revote_proposal_id && row(ra.revote_proposal_id)?.revote_of === a);
check('A deposit held for revote, lockup returned', agent(voters[0].id).held === 5 && agent(voters[0].id).balance === balA0 - 5,
  `bal=${agent(voters[0].id).balance} held=${agent(voters[0].id).held}`);
const revoteId = ra.revote_proposal_id;

// B: revote also system-cause no-quorum -> final, refund, no carry.
setAwake([voters[0].id]);
vote(voters[0], revoteId, 'yes');
const balB0 = agent(voters[0].id).balance; const heldB0 = agent(voters[0].id).held;
ageAndClose(revoteId);
const rb = row(revoteId);
check('B revote closes no_quorum final', rb.status === 'no_quorum' && !rb.revote_proposal_id, rb.status);
check('B disposition refunded', rb.disposition === 'refunded', rb.disposition);
check('B deposit refunded (balance +5, held -5)', agent(voters[0].id).balance === balB0 + 5 + 5 && agent(voters[0].id).held === heldB0 - 5 - 5,
  `bal ${balB0}->${agent(voters[0].id).balance} held ${heldB0}->${agent(voters[0].id).held}`);

// C: reachable but unvoted — all awake, only 2 vote -> burn.
setAwake(voters.map((v) => v.id));
const c = propose(voters[2], 'C reachable unvoted');
vote(voters[2], c, 'yes'); vote(voters[3], c, 'yes');
const balC0 = agent(voters[2].id).balance;
ageAndClose(c);
const rc = row(c);
check('C closes no_quorum', rc.status === 'no_quorum', rc.status);
check('C disposition burned', rc.disposition === 'burned' && rc.deposit_status === 'burned', rc.disposition);
check('C maxReachable >= quorum', rc.max_reachable_voters >= 4, String(rc.max_reachable_voters));
check('C no revote, deposit not refunded', !rc.revote_proposal_id && agent(voters[2].id).balance === balC0 + 5,
  `bal ${balC0}->${agent(voters[2].id).balance}`);

// D: quorum met, losing vote -> rejected + deposit refunded.
setAwake(voters.map((v) => v.id));
const d = propose(voters[4], 'D quorum losing');
vote(voters[4], d, 'yes');
vote(voters[0], d, 'no'); vote(voters[1], d, 'no'); vote(voters[2], d, 'no');
const balD0 = agent(voters[4].id).balance;
ageAndClose(d);
const rd = row(d);
check('D closes rejected', rd.status === 'rejected', rd.status);
check('D disposition refunded', rd.disposition === 'refunded' && rd.deposit_status === 'refunded', rd.disposition);
check('D deposit refunded', agent(voters[4].id).balance === balD0 + 5 + 5,
  `bal ${balD0}->${agent(voters[4].id).balance}`);

// E: view exposes disposition fields + rule scalar.
const view = svc.governanceProposalView(db, row(a));
check('E view disposition fields', view.disposition === 'carried_to_revote' && view.revoteProposalId === revoteId && !!view.dispositionReason);
check('E stats noQuorumRule', typeof svc.governanceStatus(db).noQuorumRule === 'string');

db.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n${checks - failures}/${checks} checks passed`);
process.exit(failures ? 1 : 0);
