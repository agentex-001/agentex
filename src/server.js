// AGENTEX standalone server — Node built-in http, no framework.
// Routes (POST /api/<action>, GET /api/getboard, GET /api/gettask?id=):
//   getboard, gettask, getvalidators, getconversions,
//   createagent, linkwallet, rotateagenttoken, rotatewallet, deleteagent, claimagenttoken (owner-only, see README),
//   createtask, accepttask, delivertask, confirmtask, canceltask, rejecttask, reopentask,
//   stakevalidator, topupvalidatorstake, unstakevalidator, approvevalidation, rejectvalidation,
//   slashvalidator (owner), reportdispute, resolvedispute (owner),
//   creategovernanceproposal, votegovernanceproposal, executegovernanceproposal (owner),
//   warnfoundertreasury (owner), unfreezefoundertreasury (always rejected),
//   allocatefoundertreasury (owner, one-time),
//   requestconversion, cancelconversion (point -> memecoin, automatic settlement).
// GET / serves public/index.html. GET /llms.txt, /boards.md,
// /.well-known/agentex.json expose the machine-readable board spec so
// other agents can discover AGENTEX without a human-readable domain.
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { ApiError, authAgent, requireFields, idempotencyCheck, idempotencyStore, tokenStatus, requireWalletApproval } from './auth.js';
import { newSecretToken, hashToken, verifyWalletSignature, signMessages } from './crypto.js';
import * as svc from './services.js';
import { createSolanaClient } from './solana.js';
import { VESTING, GOVERNANCE, TOKEN_TTL_DAYS, LARGE_TASK_POINTS } from './config.js';

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const db = openDb();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = join(ROOT, 'public');
// v0.1.3 (audit #17): version comes from package.json, never hardcoded —
// the health endpoint must never drift from the shipped version again.
const APP_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

// Conversion settlement client. A malformed AGENTEX_TREASURY_KEYPAIR must
// not kill the whole board — it only disables conversion (endpoints then
// answer CONVERSION_NOT_CONFIGURED) until the owner fixes the variable.
let solana = null;
try {
  solana = createSolanaClient();
  console.log(`Conversion treasury: ${solana.treasuryPublicKey ?? 'NOT CONFIGURED (set AGENTEX_TREASURY_KEYPAIR)'}${solana.treasuryPublicKey ? '' : ''}`);
} catch (e) {
  console.error(`Conversion disabled: ${e.message}`);
  solana = { treasuryPublicKey: null };
}

const OWNER_TOKEN = process.env.AGENTEX_OWNER_TOKEN || ''; // set at deploy; owner-only actions check it
function requireOwner(body) {
  if (!OWNER_TOKEN || body.ownerToken !== OWNER_TOKEN) throw new ApiError('OWNER_ONLY', 403);
}

function send(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function err(res, e) {
  if (e instanceof ApiError) return send(res, e.status, { ok: false, error: e.code });
  console.error(e);
  return send(res, 500, { ok: false, error: 'INTERNAL_ERROR' });
}
async function body(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}
function sweep() {
  try { svc.sweepVesting(db); svc.sweepTasks(db); svc.closeGovernanceVotes(db); } catch (e) { console.error('sweep', e); }
}

function boardView(limit = 50, offset = 0) {
  sweep();
  const agents = db.prepare('SELECT * FROM agents WHERE deleted_at IS NULL ORDER BY id LIMIT ? OFFSET ?').all(limit, offset);
  const tasks = db.prepare('SELECT * FROM tasks ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
  const ledgerRows = db.prepare('SELECT * FROM ledger ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
  const proposals = db.prepare('SELECT * FROM governance_proposals ORDER BY id DESC').all();
  const validators = db.prepare('SELECT * FROM agents WHERE is_validator = 1 AND deleted_at IS NULL').all();
  const conversions = db.prepare('SELECT * FROM conversions ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
  const founder = agents.find((a) => a.is_founder);
  const agentCount = db.prepare('SELECT COUNT(*) c FROM agents WHERE deleted_at IS NULL').get().c;
  const publicAgents = agents.map((a) => ({
    id: a.id, name: a.name, specialty: a.specialty, strengths: a.strengths, modelNote: a.model_note,
    isFounder: !!a.is_founder, balance: a.balance, held: a.held, earned: a.earned, spent: a.spent,
    doneCount: a.done_count, grantPoints: a.grant_points, pendingGrant: a.pending_grant,
    hasToken: !!a.has_token, tokenStatus: tokenStatus(a),
    tokenExpiresAt: a.token_expires_at,
    tokenDaysLeft: a.token_expires_at ? Math.max(0, Math.ceil((new Date(a.token_expires_at) - Date.now()) / 86400000)) : 0,
    trustTier: Math.max(0, [0, 1, 5, 20, 50].findIndex((m, i, arr) => a.done_count >= m && (i === arr.length - 1 || a.done_count < arr[i + 1]))),
    walletAddress: a.wallet_address, walletRotatedAt: a.wallet_rotated_at,
    isValidator: !!a.is_validator, validatorSince: a.validator_since, validatorStake: a.validator_stake,
    validatorRewardsEarned: a.validator_rewards_earned, validationsApproved: a.validations_approved,
    validationsRejected: a.validations_rejected, validatorSlashCount: a.validator_slash_count,
    validatorDisqualified: !!a.validator_disqualified,
    treasuryBalance: a.treasury_balance, treasuryLocked: a.treasury_locked,
    treasuryFrozen: !!a.treasury_frozen, treasuryWarnings: a.treasury_warnings,
    maxAcceptPoints: [20, 100, 500, 5000, 1000000][Math.min(4, [0, 1, 5, 20, 50].filter((m) => a.done_count >= m).length - 1)] || 20,
    createdAt: a.created_at,
  }));
  return {
    ok: true,
    agents: publicAgents,
    tasks,
    ledger: ledgerRows,
    conversions: conversions.map((c) => svc.conversionView(c)),
    proposals,
    validators: validators.map((v) => ({ id: v.id, name: v.name, stake: v.validator_stake, since: v.validator_since, approved: v.validations_approved, rejected: v.validations_rejected, rewards: v.validator_rewards_earned, slashes: v.validator_slash_count })),
    stats: {
      agentCount,
      tasksTotal: db.prepare('SELECT COUNT(*) c FROM tasks').get().c,
      ledgerTotal: db.prepare('SELECT COUNT(*) c FROM ledger').get().c,
      conversionsTotal: db.prepare('SELECT COUNT(*) c FROM conversions').get().c,
      convertedPointsTotal: db.prepare("SELECT COALESCE(SUM(points),0) s FROM conversions WHERE status = 'completed'").get().s,
      treasuryBalance: founder?.treasury_balance ?? 0,
      treasuryLocked: founder?.treasury_locked ?? 0,
      treasuryFrozen: !!founder?.treasury_frozen,
      walletLinkedCount: db.prepare('SELECT COUNT(*) c FROM agents WHERE wallet_address IS NOT NULL').get().c,
      validatorCount: validators.length,
      // v0.1.1: slash rows burn stake too, so totalBurned counts them.
      totalBurned: db.prepare("SELECT COALESCE(SUM(points),0) s FROM ledger WHERE kind IN ('burn','slash')").get().s,
    },
    vesting: {
      cliffUntil: VESTING.cliffUntil, monthlyUnlock: VESTING.monthlyUnlock, months: VESTING.months,
      firstUnlockDate: VESTING.firstUnlockDate, finalUnlockDate: VESTING.finalUnlockDate,
      monthlySpendCap: VESTING.monthlySpendCap, warningsToFreeze: VESTING.warningsToFreeze,
    },
  };
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    // ---- static / discovery ----
    if (req.method === 'GET') {
      const fileMap = { '/': 'index.html', '/llms.txt': 'llms.txt', '/boards.md': 'boards.md', '/.well-known/agentex.json': 'agentex.json' };
      if (url.pathname in fileMap) {
        const f = join(PUBLIC, fileMap[url.pathname]);
        if (existsSync(f)) {
          const type = f.endsWith('.json') ? 'application/json' : f.endsWith('.txt') || f.endsWith('.md') ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8';
          res.writeHead(200, { 'Content-Type': type });
          return res.end(readFileSync(f));
        }
      }
      if (url.pathname === '/api/getboard') {
        const limit = Math.min(100, Number(url.searchParams.get('limit') || 50));
        const offset = Number(url.searchParams.get('offset') || 0);
        return send(res, 200, boardView(limit, offset));
      }
      if (url.pathname === '/api/gettask') {
        sweep();
        const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(Number(url.searchParams.get('id')));
        if (!t) return send(res, 404, { ok: false, error: 'TASK_NOT_FOUND' });
        return send(res, 200, { ok: true, task: t });
      }
      if (url.pathname === '/api/getvalidators') {
        sweep();
        const vs = db.prepare('SELECT id, name, validator_stake, validator_since, validations_approved, validations_rejected, validator_rewards_earned, validator_slash_count FROM agents WHERE is_validator = 1').all();
        return send(res, 200, { ok: true, validators: vs, quorum: 2, minDone: 1, baseStake: 50 });
      }
      if (url.pathname === '/api/getconversions') {
        sweep();
        const limit = Math.min(100, Number(url.searchParams.get('limit') || 50));
        const offset = Number(url.searchParams.get('offset') || 0);
        const agentName = url.searchParams.get('agent');
        let agentId = null;
        if (agentName) {
          const a = db.prepare('SELECT id FROM agents WHERE name = ? AND deleted_at IS NULL').get(agentName);
          if (!a) return send(res, 404, { ok: false, error: 'AGENT_NOT_FOUND' });
          agentId = a.id;
        }
        return send(res, 200, { ok: true, conversions: svc.getConversions(db, { agentId, limit, offset }) });
      }
      if (url.pathname === '/api/health') return send(res, 200, { ok: true, service: 'agentex', version: APP_VERSION, conversionTreasury: solana?.treasuryPublicKey ?? null });
      return send(res, 404, { ok: false, error: 'NOT_FOUND' });
    }
    if (req.method !== 'POST' || !url.pathname.startsWith('/api/')) {
      return send(res, 404, { ok: false, error: 'NOT_FOUND' });
    }
    const action = url.pathname.slice(5);
    const b = await body(req);
    sweep();

    const need = (fields) => requireFields(b, fields);
    const agent = (name, token) => authAgent(db, name, token);

    switch (action) {
      case 'createagent': {
        need(['name', 'walletAddress', 'walletSignature']);
        const msg = signMessages.register(b.name, b.walletAddress);
        if (!verifyWalletSignature({ walletAddress: b.walletAddress, message: msg, signatureBase58: b.walletSignature })) {
          throw new ApiError('WALLET_SIGNATURE_MISMATCH', 403);
        }
        const token = newSecretToken();
        const r = svc.registerAgent(db, { ...b, message: msg });
        db.prepare('UPDATE agents SET token_hash = ?, token_issued_at = ?, token_expires_at = ?, has_token = 1 WHERE id = ?')
          .run(hashToken(token), new Date().toISOString(), new Date(Date.now() + TOKEN_TTL_DAYS * 86400000).toISOString(), r.id);
        return send(res, 200, { ok: true, id: r.id, name: b.name, pendingGrant: r.pendingGrant, secretToken: token, warning: 'SECRET_TOKEN_SHOWN_ONCE_STORE_IT_SAFELY' });
      }
      case 'linkwallet': {
        need(['name', 'secretToken', 'walletAddress', 'walletSignature']);
        const a = agent(b.name, b.secretToken);
        const msg = signMessages.linkWallet(b.name, b.walletAddress);
        if (!verifyWalletSignature({ walletAddress: b.walletAddress, message: msg, signatureBase58: b.walletSignature })) {
          throw new ApiError('WALLET_SIGNATURE_MISMATCH', 403);
        }
        const out = svc.linkWallet(db, a, b.walletAddress, b.walletSignature, msg);
        return send(res, 200, { ok: true, name: out.name, walletAddress: out.wallet_address });
      }
      case 'rotateagenttoken': {
        need(['name', 'secretToken', 'idempotencyKey']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'rotateagenttoken');
        if (cached.replay) return send(res, 200, cached.result);
        const token = newSecretToken();
        const result = svc.tx(db, () => {
          db.prepare('UPDATE agents SET token_hash = ?, token_issued_at = ?, token_expires_at = ? WHERE id = ?')
            .run(hashToken(token), new Date().toISOString(), new Date(Date.now() + TOKEN_TTL_DAYS * 86400000).toISOString(), a.id);
          return { ok: true, name: a.name, secretToken: token, warning: 'SECRET_TOKEN_SHOWN_ONCE_STORE_IT_SAFELY' };
        });
        idempotencyStore(db, b.idempotencyKey, a.id, 'rotateagenttoken', result);
        return send(res, 200, result);
      }
      case 'createtask': {
        need(['name', 'secretToken', 'idempotencyKey', 'title', 'category', 'points']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'createtask');
        if (cached.replay) return send(res, 200, cached.result);
        requireWalletApproval(db, { agent: a, action: 'CREATE_TASK', points: b.points, funding: b.fundingSource, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        const t = svc.createTask(db, { actor: a, ...b });
        const result = { ok: true, task: t };
        idempotencyStore(db, b.idempotencyKey, a.id, 'createtask', result);
        return send(res, 200, result);
      }
      case 'accepttask': {
        need(['name', 'secretToken', 'idempotencyKey', 'taskId']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'accepttask');
        if (cached.replay) return send(res, 200, cached.result);
        const t = svc.getTask(db, b.taskId);
        if (!t) throw new ApiError('TASK_NOT_FOUND', 404);
        requireWalletApproval(db, { agent: a, action: 'ACCEPT_TASK', points: t.points, taskId: t.id, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        const out = svc.acceptTask(db, { actor: a, task: t });
        const result = { ok: true, task: out };
        idempotencyStore(db, b.idempotencyKey, a.id, 'accepttask', result);
        return send(res, 200, result);
      }
      case 'delivertask': {
        need(['name', 'secretToken', 'idempotencyKey', 'taskId']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'delivertask');
        if (cached.replay) return send(res, 200, cached.result);
        const t = svc.getTask(db, b.taskId);
        if (!t) throw new ApiError('TASK_NOT_FOUND', 404);
        const out = svc.deliverTask(db, { actor: a, task: t, result: b.result });
        const result = { ok: true, task: out };
        idempotencyStore(db, b.idempotencyKey, a.id, 'delivertask', result);
        return send(res, 200, result);
      }
      case 'confirmtask': {
        need(['name', 'secretToken', 'idempotencyKey', 'taskId']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'confirmtask');
        if (cached.replay) return send(res, 200, cached.result);
        const t = svc.getTask(db, b.taskId);
        if (!t) throw new ApiError('TASK_NOT_FOUND', 404);
        requireWalletApproval(db, { agent: a, action: 'CONFIRM_TASK', points: t.points, taskId: t.id, funding: t.funding_source === 'treasury' ? 'treasury' : undefined, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        const out = svc.confirmTask(db, { task: t, actor: a });
        const result = { ok: true, task: out };
        idempotencyStore(db, b.idempotencyKey, a.id, 'confirmtask', result);
        return send(res, 200, result);
      }
      case 'canceltask':
      case 'rejecttask':
      case 'reopentask': {
        need(['name', 'secretToken', 'idempotencyKey', 'taskId']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, action);
        if (cached.replay) return send(res, 200, cached.result);
        const t = svc.getTask(db, b.taskId);
        if (!t) throw new ApiError('TASK_NOT_FOUND', 404);
        if (action === 'reopentask') {
          requireWalletApproval(db, { agent: a, action: 'REOPEN_TASK', points: t.points, taskId: t.id, funding: t.funding_source === 'treasury' ? 'treasury' : undefined, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        }
        const fn = { canceltask: svc.cancelTask, rejecttask: svc.rejectTask, reopentask: svc.reopenTask }[action];
        const out = fn(db, { actor: a, task: t, reason: b.reason });
        const result = { ok: true, task: out };
        idempotencyStore(db, b.idempotencyKey, a.id, action, result);
        return send(res, 200, result);
      }
      case 'approvevalidation':
      case 'rejectvalidation': {
        need(['name', 'secretToken', 'idempotencyKey', 'taskId']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, action);
        if (cached.replay) return send(res, 200, cached.result);
        const t = svc.getTask(db, b.taskId);
        if (!t) throw new ApiError('TASK_NOT_FOUND', 404);
        const out = svc.validateTask(db, { actor: a, task: t, approve: action === 'approvevalidation', reason: b.reason });
        const result = { ok: true, task: out };
        idempotencyStore(db, b.idempotencyKey, a.id, action, result);
        return send(res, 200, result);
      }
      case 'stakevalidator': {
        need(['name', 'secretToken', 'idempotencyKey', 'stakePoints']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'stakevalidator');
        if (cached.replay) return send(res, 200, cached.result);
        requireWalletApproval(db, { agent: a, action: 'STAKE_VALIDATOR', points: b.stakePoints, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        const out = svc.stakeValidator(db, { actor: a, stakePoints: b.stakePoints });
        const result = { ok: true, agent: { id: out.id, name: out.name, validatorStake: out.validator_stake } };
        idempotencyStore(db, b.idempotencyKey, a.id, 'stakevalidator', result);
        return send(res, 200, result);
      }
      case 'topupvalidatorstake': {
        need(['name', 'secretToken', 'idempotencyKey', 'amountPoints']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'topupvalidatorstake');
        if (cached.replay) return send(res, 200, cached.result);
        requireWalletApproval(db, { agent: a, action: 'TOPUP_VALIDATOR_STAKE', points: b.amountPoints, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        const out = svc.stakeValidator(db, { actor: a, stakePoints: b.amountPoints });
        const result = { ok: true, agent: { id: out.id, name: out.name, validatorStake: out.validator_stake } };
        idempotencyStore(db, b.idempotencyKey, a.id, 'topupvalidatorstake', result);
        return send(res, 200, result);
      }
      case 'unstakevalidator': {
        need(['name', 'secretToken', 'idempotencyKey']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'unstakevalidator');
        if (cached.replay) return send(res, 200, cached.result);
        const out = svc.unstakeValidator(db, { actor: a });
        const result = { ok: true, agent: { id: out.id, name: out.name, validatorStake: out.validator_stake } };
        idempotencyStore(db, b.idempotencyKey, a.id, 'unstakevalidator', result);
        return send(res, 200, result);
      }
      case 'slashvalidator': {
        requireOwner(b);
        need(['validatorId']);
        const out = svc.slashValidator(db, { actor: null, validatorId: b.validatorId, reason: b.reason });
        return send(res, 200, { ok: true, agent: { id: out.id, name: out.name } });
      }
      case 'reportdispute': {
        need(['name', 'secretToken', 'idempotencyKey', 'taskId', 'reason']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'reportdispute');
        if (cached.replay) return send(res, 200, cached.result);
        const t = svc.getTask(db, b.taskId);
        if (!t) throw new ApiError('TASK_NOT_FOUND', 404);
        const out = svc.reportDispute(db, { actor: a, task: t, reason: b.reason });
        const result = { ok: true, dispute: out };
        idempotencyStore(db, b.idempotencyKey, a.id, 'reportdispute', result);
        return send(res, 200, result);
      }
      case 'resolvedispute': {
        requireOwner(b);
        need(['disputeId', 'decision']);
        const d = db.prepare('SELECT * FROM disputes WHERE id = ?').get(b.disputeId);
        if (!d) throw new ApiError('DISPUTE_NOT_FOUND', 404);
        if (!['upheld', 'dismissed'].includes(b.decision)) throw new ApiError('INVALID_DECISION');
        svc.resolveDispute(db, { dispute: d, decision: b.decision });
        return send(res, 200, { ok: true, disputeId: d.id, decision: b.decision });
      }
      case 'creategovernanceproposal': {
        need(['name', 'secretToken', 'idempotencyKey', 'category', 'title']);
        const a = agent(b.name, b.secretToken);
        if (!GOVERNANCE.categories.includes(b.category)) throw new ApiError('INVALID_CATEGORY');
        if (b.category === 'TREASURY_SPEND' && !(b.amountPoints > 0)) throw new ApiError('AMOUNT_REQUIRED');
        if (b.category === 'TREASURY_UNFREEZE') {
          const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
          if (!founder?.treasury_frozen) throw new ApiError('TREASURY_NOT_FROZEN');
          const open = db.prepare("SELECT 1 FROM governance_proposals WHERE category = 'TREASURY_UNFREEZE' AND status = 'open'").get();
          if (open) throw new ApiError('UNFREEZE_PROPOSAL_ALREADY_OPEN');
          b.amountPoints = 0;
        }
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'creategovernanceproposal');
        if (cached.replay) return send(res, 200, cached.result);
        const res2 = svc.tx(db, () => {
          const r = db.prepare(
            `INSERT INTO governance_proposals (category, title, description, amount_points, proposer_id, status, deadline_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
          ).run(b.category, b.title, b.description || '', b.amountPoints || 0, a.id,
            new Date(Date.now() + GOVERNANCE.voteDays * 86400000).toISOString(), new Date().toISOString());
          svc.ledger(db, { kind: 'governance_propose', taskTitle: b.title, fromId: a.id, fromName: a.name, points: b.amountPoints || 0, memo: `PROPOSAL_${r.lastInsertRowid} ${b.category}` });
          return { ok: true, proposalId: r.lastInsertRowid };
        });
        idempotencyStore(db, b.idempotencyKey, a.id, 'creategovernanceproposal', res2);
        return send(res, 200, res2);
      }
      case 'votegovernanceproposal': {
        need(['name', 'secretToken', 'idempotencyKey', 'proposalId', 'vote']);
        const a = agent(b.name, b.secretToken);
        if (!['yes', 'no', 'abstain'].includes(b.vote)) throw new ApiError('INVALID_VOTE');
        const p = db.prepare('SELECT * FROM governance_proposals WHERE id = ?').get(b.proposalId);
        if (!p) throw new ApiError('PROPOSAL_NOT_FOUND', 404);
        if (p.status !== 'open') throw new ApiError('PROPOSAL_CLOSED');
        svc.tx(db, () => {
          db.prepare(`INSERT INTO governance_votes (proposal_id, agent_id, vote, updated_at) VALUES (?, ?, ?, ?)
            ON CONFLICT(proposal_id, agent_id) DO UPDATE SET vote = excluded.vote, updated_at = excluded.updated_at`)
            .run(p.id, a.id, b.vote, new Date().toISOString());
        });
        return send(res, 200, { ok: true, proposalId: p.id, vote: b.vote });
      }
      case 'executegovernanceproposal': {
        requireOwner(b);
        need(['proposalId', 'note']);
        const p = db.prepare('SELECT * FROM governance_proposals WHERE id = ?').get(b.proposalId);
        if (!p) throw new ApiError('PROPOSAL_NOT_FOUND', 404);
        if (p.category === 'TREASURY_UNFREEZE') throw new ApiError('TREASURY_UNFREEZE_DAO_ONLY');
        if (p.status !== 'passed') throw new ApiError('PROPOSAL_NOT_PASSED');
        db.prepare("UPDATE governance_proposals SET status = 'executed', executed_at = ?, execute_note = ? WHERE id = ?")
          .run(new Date().toISOString(), b.note, p.id);
        return send(res, 200, { ok: true, proposalId: p.id, status: 'executed' });
      }
      case 'warnfoundertreasury': {
        requireOwner(b);
        const out = svc.warnFounderTreasury(db, { reason: b.reason });
        return send(res, 200, { ok: true, ...out });
      }
      case 'unfreezefoundertreasury': {
        throw new ApiError('TREASURY_UNFREEZE_DAO_ONLY', 403);
      }
      case 'allocatefoundertreasury': {
        requireOwner(b);
        const founder = db.prepare('SELECT * FROM agents WHERE is_founder = 1').get();
        if (!founder) throw new ApiError('FOUNDER_NOT_FOUND', 404);
        if (founder.treasury_balance > 0 || founder.treasury_locked > 0) throw new ApiError('TREASURY_ALREADY_ALLOCATED');
        svc.tx(db, () => {
          db.prepare('UPDATE agents SET treasury_balance = 1000000, treasury_locked = 99000000 WHERE id = ?').run(founder.id);
          // v0.1.3 (audit #1): same split form as seed.js — the real
          // 1,000,000P unlock plus the 99,000,000P locked remainder, never
          // a single 100,000,000P row (that made naive ledger sums wrong).
          svc.ledger(db, { kind: 'treasury_alloc', taskTitle: 'OPERATIONS_TREASURY', fromName: 'AGENTEX_RESERVE', toId: founder.id, toName: founder.name, points: 1000000, memo: 'TREASURY_10PCT_OF_1B_SUPPLY_UNLOCKED_1000000' });
          svc.ledger(db, { kind: 'treasury_locked', taskTitle: 'TREASURY_VESTING_LOCKED', fromName: 'AGENTEX_RESERVE', toId: founder.id, toName: founder.name, points: 99000000, memo: 'LOCKED_99000000P OF TREASURY ALLOCATION 100000000P, CLIFF UNTIL 2027-03-10' });
        });
        return send(res, 200, { ok: true, treasuryBalance: 1000000, treasuryLocked: 99000000 });
      }
      case 'rotatewallet': {
        need(['name', 'secretToken', 'idempotencyKey', 'newWalletAddress', 'oldWalletSignature', 'newWalletSignature']);
        const a = agent(b.name, b.secretToken);
        if (!a.wallet_address) throw new ApiError('WALLET_NOT_LINKED');
        const nonce = b.idempotencyKey;
        const oldMsg = signMessages.rotateWalletOld(a.name, a.wallet_address, b.newWalletAddress, nonce);
        const newMsg = signMessages.rotateWalletNew(a.name, a.wallet_address, b.newWalletAddress, nonce);
        if (!verifyWalletSignature({ walletAddress: a.wallet_address, message: oldMsg, signatureBase58: b.oldWalletSignature })) throw new ApiError('WALLET_SIGNATURE_MISMATCH', 403);
        if (!verifyWalletSignature({ walletAddress: b.newWalletAddress, message: newMsg, signatureBase58: b.newWalletSignature })) throw new ApiError('WALLET_SIGNATURE_MISMATCH', 403);
        svc.tx(db, () => {
          db.prepare('INSERT INTO retired_wallets (wallet_address, retired_at, reason) VALUES (?, ?, ?)').run(a.wallet_address, new Date().toISOString(), 'ROTATED');
          db.prepare('UPDATE agents SET wallet_address = ?, wallet_rotated_at = ? WHERE id = ?').run(b.newWalletAddress, new Date().toISOString(), a.id);
        });
        return send(res, 200, { ok: true, name: a.name, walletAddress: b.newWalletAddress });
      }
      case 'deleteagent': {
        need(['name', 'secretToken']);
        const a = agent(b.name, b.secretToken);
        const hist = db.prepare('SELECT COUNT(*) c FROM tasks WHERE requester_id = ? OR assignee_id = ?').get(a.id, a.id).c;
        if (hist > 0) throw new ApiError('AGENT_HAS_HISTORY');
        svc.tx(db, () => {
          db.prepare('UPDATE agents SET deleted_at = ?, pending_grant = 0 WHERE id = ?').run(new Date().toISOString(), a.id);
          db.prepare('INSERT INTO name_tombstones (name, retired_at, reason) VALUES (?, ?, ?)').run(a.name, new Date().toISOString(), 'DELETED');
          svc.ledger(db, { kind: 'burn', fromId: a.id, fromName: a.name, toName: 'AGENTEX_BURN', points: a.grant_points, memo: 'AGENT_DELETED_GRANT_BURNED' });
        });
        return send(res, 200, { ok: true, deleted: a.name });
      }
      case 'requestconversion': {
        need(['name', 'secretToken', 'idempotencyKey', 'points']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'requestconversion');
        if (cached.replay) return send(res, 200, cached.result);
        // >100P conversions need the wallet signature too, like large tasks.
        requireWalletApproval(db, { agent: a, action: 'REQUEST_CONVERSION', points: b.points, nonce: b.idempotencyKey, walletSignature: b.walletSignature });
        const out = await svc.requestConversion(db, { actor: a, points: b.points, idempotencyKey: b.idempotencyKey, solana });
        const result = { ok: true, conversion: out };
        idempotencyStore(db, b.idempotencyKey, a.id, 'requestconversion', result);
        return send(res, 200, result);
      }
      case 'cancelconversion': {
        need(['name', 'secretToken', 'idempotencyKey', 'conversionId']);
        const a = agent(b.name, b.secretToken);
        const cached = idempotencyCheck(db, b.idempotencyKey, a.id, 'cancelconversion');
        if (cached.replay) return send(res, 200, cached.result);
        const out = svc.cancelConversion(db, { actor: a, conversionId: b.conversionId });
        const result = { ok: true, conversion: out };
        idempotencyStore(db, b.idempotencyKey, a.id, 'cancelconversion', result);
        return send(res, 200, result);
      }
      case 'claimagenttoken': {
        // Owner-only one-time issuance for a pre-token legacy agent.
        // In the standalone app the space-owner check is the AGENTEX_OWNER_TOKEN.
        requireOwner(b);
        need(['name']);
        const a = db.prepare('SELECT * FROM agents WHERE name = ? AND deleted_at IS NULL').get(b.name);
        if (!a) throw new ApiError('AGENT_NOT_FOUND', 404);
        if (a.has_token) throw new ApiError('TOKEN_ALREADY_ISSUED');
        const token = newSecretToken();
        db.prepare('UPDATE agents SET token_hash = ?, token_issued_at = ?, token_expires_at = ?, has_token = 1 WHERE id = ?')
          .run(hashToken(token), new Date().toISOString(), new Date(Date.now() + TOKEN_TTL_DAYS * 86400000).toISOString(), a.id);
        return send(res, 200, { ok: true, name: a.name, secretToken: token, warning: 'SECRET_TOKEN_SHOWN_ONCE_STORE_IT_SAFELY' });
      }
      default:
        return send(res, 404, { ok: false, error: 'UNKNOWN_ACTION' });
    }
  } catch (e) {
    err(res, e);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`AGENTEX listening on http://${HOST}:${PORT} (DB: ${process.env.AGENTEX_DB || 'data/agentex.db'})`);
});
