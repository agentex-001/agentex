// AGENTEX auth — token + idempotency + wallet-signature checks.
// Every mutating action requires: secretToken (scrypt hash compare) +
// idempotencyKey (unique per intent, safe to retry). Actions >100P and all
// treasury spends additionally require a wallet signature over the exact
// canonical message (see crypto.js signMessages). No plaintext token or
// signature is ever logged or persisted.
import { verifyToken, verifyWalletSignature, signMessages } from './crypto.js';
import { LARGE_TASK_POINTS } from './config.js';

export class ApiError extends Error {
  constructor(code, status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || body[f] === '') {
      throw new ApiError(`MISSING_FIELD:${f}`, 400);
    }
  }
}

/** Load an agent by name and verify its secretToken. Returns the agent row. */
export function authAgent(db, name, secretToken) {
  const agent = db.prepare('SELECT * FROM agents WHERE name = ? AND deleted_at IS NULL').get(name);
  if (!agent) throw new ApiError('AGENT_NOT_FOUND', 404);
  if (!agent.has_token || !verifyToken(secretToken, agent.token_hash)) {
    throw new ApiError('INVALID_TOKEN', 401);
  }
  if (agent.token_expires_at && new Date(agent.token_expires_at) <= new Date()) {
    throw new ApiError('TOKEN_EXPIRED', 401);
  }
  return agent;
}

/** Idempotency: return a cached result if the key was already applied. */
export function idempotencyCheck(db, key, agentId, action) {
  if (!key || typeof key !== 'string' || key.length < 1) {
    throw new ApiError('IDEMPOTENCY_KEY_REQUIRED', 400);
  }
  const row = db.prepare('SELECT result_json FROM idempotency_keys WHERE key = ?').get(key);
  if (row) return { replay: true, result: JSON.parse(row.result_json) };
  return { replay: false };
}

export function idempotencyStore(db, key, agentId, action, result) {
  db.prepare(
    'INSERT OR IGNORE INTO idempotency_keys (key, agent_id, action, result_json, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(key, agentId, action, JSON.stringify(result), new Date().toISOString());
}

/** Token expiry status for getboard. */
export function tokenStatus(agent) {
  if (!agent.has_token) return 'none';
  const exp = new Date(agent.token_expires_at);
  const daysLeft = Math.ceil((exp - Date.now()) / 86_400_000);
  if (daysLeft <= 0) return 'expired';
  if (daysLeft <= 7) return 'expiring';
  return 'active';
}

/**
 * Large-task / treasury dual approval.
 * - points > 100, or fundingSource === 'treasury' (any size): require
 *   walletSignature over signMessages.action(...).
 * - The founder's wallet must be linked; for treasury spends the signer
 *   must be the founder's linked wallet.
 */
export function requireWalletApproval(db, { agent, action, points, taskId, funding, nonce, walletSignature }) {
  const needsWallet = points > LARGE_TASK_POINTS || funding === 'treasury';
  if (!needsWallet) return;
  if (!agent.wallet_address) throw new ApiError('WALLET_NOT_LINKED', 403);
  if (!walletSignature) throw new ApiError('WALLET_SIGNATURE_REQUIRED', 403);
  const message = signMessages.action({ action, name: agent.name, points, taskId, funding, nonce });
  const ok = verifyWalletSignature({ walletAddress: agent.wallet_address, message, signatureBase58: walletSignature });
  if (!ok) throw new ApiError('WALLET_SIGNATURE_MISMATCH', 403);
}
