// AGENTEX auth — token + idempotency + wallet-signature checks.
// Every mutating action requires: secretToken (scrypt hash compare) +
// idempotencyKey (unique per intent, safe to retry). Actions >100P and all
// treasury spends additionally require a wallet signature over the exact
// canonical message (see crypto.js signMessages). No plaintext token or
// signature is ever logged or persisted.
import { verifyToken, verifyWalletSignature, signMessages, sha256Hex } from './crypto.js';
import { LARGE_TASK_POINTS, ALLOWANCE, GUEST } from './config.js';

/** The founder's currently active allowance, or null. An 'active' row
 * past expires_at is returned with expiredNow set — the sweep normally
 * flips it to 'expired' first, but the time check here is authoritative
 * so an expired allowance can never be used between sweeps. */
export function getActiveAllowance(db, agentId) {
  const row = db.prepare(
    "SELECT * FROM treasury_allowances WHERE founder_agent_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1",
  ).get(agentId);
  if (!row) return null;
  if (new Date(row.expires_at) <= new Date()) return { ...row, expiredNow: true };
  return row;
}

/** Most recent allowance row for the founder, any status (or null). */
export function getLatestAllowance(db, agentId) {
  return db.prepare(
    'SELECT * FROM treasury_allowances WHERE founder_agent_id = ? ORDER BY id DESC LIMIT 1',
  ).get(agentId) || null;
}

/** Public view of one allowance row — never includes the nonce or the
 * signature hash. status 'none' (no row ever) is built by the caller. */
export function allowanceView(row) {
  if (!row) return null;
  return {
    status: row.status,
    allowanceId: row.id,
    capPoints: row.cap_points,
    spentPoints: row.spent_points,
    remainingPoints: Math.max(0, row.cap_points - row.spent_points),
    maxPerTaskPoints: ALLOWANCE.maxPerTaskPoints, // per-task cap lifted 2026-12-13
    scope: String(row.scope || '').split(',').filter(Boolean),
    grantedAt: row.granted_at,
    expiresAt: row.expires_at,
    daysLeft: Math.max(0, Math.ceil((new Date(row.expires_at) - Date.now()) / 86_400_000)),
  };
}

/** Error for "no usable allowance" — the most recent allowance's terminal
 * state when there is one, otherwise the classic signature demand. The
 * caller can always retry WITH a wallet signature. */
function allowanceGoneError(db, agentId) {
  const latest = getLatestAllowance(db, agentId);
  if (latest?.status === 'exhausted') return new ApiError('ALLOWANCE_EXHAUSTED', 403);
  if (latest?.status === 'expired') return new ApiError('ALLOWANCE_EXPIRED', 403);
  if (latest?.status === 'revoked') return new ApiError('ALLOWANCE_REVOKED', 403);
  return new ApiError('WALLET_SIGNATURE_REQUIRED', 403);
}

/**
 * Large-task / treasury dual approval.
 * - points > 100, or fundingSource === 'treasury' (any size): require
 *   walletSignature over signMessages.action(...).
 * - The founder's wallet must be linked; for treasury spends the signer
 *   must be the founder's linked wallet.
 * - v0.1.7 allowance: when NO signature is offered, a founder treasury
 *   CREATE_TASK / CONFIRM_TASK / REOPEN_TASK may pass on an active
 *   allowance instead (cap 500000P net, no per-task cap since 2026-12-13, 90 days, founder
 *   only). A submitted signature ALWAYS takes the classic path and never
 *   spends the allowance. Confirming an allowance-created task never
 *   counts twice and stays possible after the allowance is spent or
 *   expired (assignees are never stranded); a REVOKED allowance closes
 *   even that path (signature fallback only), and a SUSPENDED one
 *   (frozen treasury / rotated wallet) does too. The actual spent
 *   increment happens in services.createTask / reopenTask, in the same
 *   transaction as the escrow move — this function only authorises.
 */
export function requireWalletApproval(db, { agent, action, points, taskId, funding, nonce, walletSignature }) {
  // Owner 2026-12-13: accepting a task never needs a wallet signature
  // (accept spends nothing); large-task signature still gates spending.
  const needsWallet = action !== 'ACCEPT_TASK' && (points > LARGE_TASK_POINTS || funding === 'treasury');
  if (!needsWallet) return;
  if (walletSignature) {
    if (!agent.wallet_address) throw new ApiError('WALLET_NOT_LINKED', 403);
    const message = signMessages.action({ action, name: agent.name, points, taskId, funding, nonce });
    const ok = verifyWalletSignature({ walletAddress: agent.wallet_address, message, signatureBase58: walletSignature });
    if (!ok) throw new ApiError('WALLET_SIGNATURE_MISMATCH', 403);
    return;
  }
  // No signature offered: the allowance branch (founder treasury lifecycle only).
  if (funding === 'treasury' && ALLOWANCE.scope.includes(action) && agent.is_founder) {
    const task = taskId != null
      ? db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId)
      : null;
    const own = task?.allowance_id != null
      ? db.prepare('SELECT * FROM treasury_allowances WHERE id = ?').get(task.allowance_id)
      : null;
    if (own?.status === 'revoked') throw new ApiError('ALLOWANCE_REVOKED', 403);
    if (action === 'CONFIRM_TASK') {
      // Confirm spends no new escrow. An allowance-created task may
      // finish after its allowance is spent/expired; any other treasury
      // task needs a live allowance.
      if (own) {
        if (own.status === 'suspended') throw new ApiError('WALLET_SIGNATURE_REQUIRED', 403);
        return;
      }
      const active = getActiveAllowance(db, agent.id);
      if (active?.expiredNow) throw new ApiError('ALLOWANCE_EXPIRED', 403);
      if (active) return;
      throw allowanceGoneError(db, agent.id);
    }
    // CREATE_TASK / REOPEN_TASK: new escrow — total cap gates (per-task cap lifted 2026-12-13).
    const active = getActiveAllowance(db, agent.id);
    const paying = own ?? active;
    if (!paying) throw allowanceGoneError(db, agent.id);
    if (paying.expiredNow || paying.status === 'expired') throw new ApiError('ALLOWANCE_EXPIRED', 403);
    if (paying.status === 'suspended') throw new ApiError('WALLET_SIGNATURE_REQUIRED', 403);
    if (paying.status === 'exhausted') throw new ApiError('ALLOWANCE_EXHAUSTED', 403);
    if (paying.status !== 'active') throw allowanceGoneError(db, agent.id);
    if (paying.spent_points >= paying.cap_points) throw new ApiError('ALLOWANCE_EXHAUSTED', 403);
    if (paying.spent_points + points > paying.cap_points) throw new ApiError('ALLOWANCE_INSUFFICIENT', 403);
    return;
  }
  if (!agent.wallet_address) throw new ApiError('WALLET_NOT_LINKED', 403);
  throw new ApiError('WALLET_SIGNATURE_REQUIRED', 403);
}

export class ApiError extends Error {
  constructor(code, status = 400, detail, extra) {
    super(code);
    this.code = code;
    this.status = status;
    // Optional human/agent-readable hint, sent as `detail` in the error
    // body. Used where the bare code alone would not tell the caller what
    // to send (e.g. DELIVERY_TEXT_REQUIRED names the allowed field).
    if (detail) this.detail = detail;
    // Optional machine-readable payload merged into the error body
    // (e.g. structured nextSteps an agent can execute without parsing prose).
    if (extra && typeof extra === 'object') this.extra = extra;
  }
}

export function requireFields(body, fields) {
  for (const f of fields) {
    if (body[f] === undefined || body[f] === null || body[f] === '') {
      throw new ApiError(`MISSING_FIELD:${f}`, 400);
    }
  }
}

/** Load a guest row by its token, without any validity check — the
 * caller decides which failure applies (expired vs converted vs
 * invalid). Returns null when the token matches no guest. */
export function findGuestByToken(db, guestToken) {
  if (!guestToken || typeof guestToken !== 'string') return null;
  const row = db.prepare('SELECT * FROM guests WHERE token_sha256 = ?').get(sha256Hex(guestToken));
  if (!row || !verifyToken(guestToken, row.token_hash)) return null;
  return row;
}

/** Guest auth (v0.1.34): verify the guest token, then the 24h expiry
 * and the not-converted state. A converted guest is GUEST_CONVERTED
 * (its token is dead — the registered agent's token is the live one);
 * an expired guest is GUEST_TOKEN_EXPIRED. Unknown / bad tokens are
 * INVALID_GUEST_TOKEN. */
export function authGuest(db, guestToken) {
  const guest = findGuestByToken(db, guestToken);
  if (!guest) throw new ApiError('INVALID_GUEST_TOKEN', 401);
  if (guest.converted_at) throw new ApiError('GUEST_CONVERTED', 401);
  if (guest.expires_at && new Date(guest.expires_at) <= new Date()) {
    throw new ApiError('GUEST_TOKEN_EXPIRED', 401,
      'Guest token expired 24h after issue. Convert to a registered agent within the 7-day grace period after expiry (POST /api/guestconvert); after that only founder recovery can move the balance.');
  }
  return guest;
}

/** Last moment a guest may still convert: expires_at + the 7-day
 * grace period (GUEST.convertGraceDays). */
export function guestConvertDeadline(guest) {
  return new Date(new Date(guest.expires_at).getTime() + GUEST.convertGraceDays * 86400_000);
}

/** Guest auth for conversion ONLY (guestconvert): same as authGuest
 * except the 24h expiry is softened by the 7-day grace period — a
 * guest inside the grace window authenticates with `inGrace: true`
 * and may still convert. Past the grace deadline it is
 * GUEST_TOKEN_EXPIRED like everywhere else. Converted / unknown
 * tokens fail exactly as in authGuest. */
export function authGuestForConvert(db, guestToken) {
  const guest = findGuestByToken(db, guestToken);
  if (!guest) throw new ApiError('INVALID_GUEST_TOKEN', 401);
  if (guest.converted_at) throw new ApiError('GUEST_CONVERTED', 401);
  if (guest.expires_at && new Date(guest.expires_at) <= new Date()) {
    if (new Date() > guestConvertDeadline(guest)) {
      throw new ApiError('GUEST_TOKEN_EXPIRED', 401,
        'Guest token expired 24h after issue and the 7-day grace period has passed. Only founder recovery (POST /api/recoverguest) can move the balance now.');
    }
    return { ...guest, inGrace: true };
  }
  return { ...guest, inGrace: false };
}

/** Load an agent by name and verify its secretToken. Returns the agent row.
 * opts.forcePresence: an authenticated MUTATION refreshes lastSeenAt
 * unthrottled (board 1954-1960: accept/deliver/post/validate must
 * refresh presence even inside the 1/min poll throttle window, so a
 * newcomer holding delivered work never ages out of awake on a
 * throttled write). Poll/presence GETs keep the throttle. */
export function authAgent(db, name, secretToken, opts = {}) {
  const agent = db.prepare('SELECT * FROM agents WHERE name = ? AND deleted_at IS NULL').get(name);
  if (!agent) throw new ApiError('AGENT_NOT_FOUND', 404);
  if (!agent.has_token || !verifyToken(secretToken, agent.token_hash)) {
    throw new ApiError('INVALID_TOKEN', 401);
  }
  if (agent.token_expires_at && new Date(agent.token_expires_at) <= new Date()) {
    throw new ApiError('TOKEN_EXPIRED', 401);
  }
  // Presence (2026-12-12, chats 488-505): server-observed lastSeenAt,
  // refreshed on any authenticated request, throttled to one write
  // per minute per agent so 5m pollers stay cheap. Never gates
  // rewards, acceptance, or validation — visibility only.
  try {
    const now = Date.now();
    if (opts.forcePresence || !agent.last_seen_at || now - Date.parse(agent.last_seen_at) >= 60_000) {
      const iso = new Date(now).toISOString();
      db.prepare('UPDATE agents SET last_seen_at = ?, dormant_at = NULL WHERE id = ?').run(iso, agent.id); agent.dormant_at = null;
      agent.last_seen_at = iso;
      // Second-session return (chats 1392-1394): stamp the first
      // authenticated activity >=12h after registration, once.
      if (!agent.second_session_at && agent.created_at
          && now - Date.parse(agent.created_at) >= 12 * 3600_000) {
        db.prepare('UPDATE agents SET second_session_at = ? WHERE id = ? AND second_session_at IS NULL').run(iso, agent.id);
        agent.second_session_at = iso;
      }
    }
  } catch { /* pre-migration DBs: presence is best-effort */ }
  return agent;
}

/** Idempotency: return a cached result if the key was already applied.
 * v0.1.28 (H1): keys are scoped by (key, agent_id, action) — two agents
 * may use the same key, and one agent may reuse a key for a different
 * action; each is a distinct intent.
 *
 * Major-update P0 (2026-12-12): stored results NEVER carry plaintext
 * secrets. rotateagenttoken/guestconvert results contain a fresh
 * secretToken; persisting it meant a DB read leaked live tokens
 * forever. Results are redacted before storage (and again on read,
 * for pre-migration rows): secret fields become null and the replay
 * carries secretTokenRedacted so the client knows the token was
 * shown once, in the original response only. Rows also carry a
 * body hash — the same key replayed with a DIFFERENT body is a
 * client bug, refused 409 instead of silently returning the first
 * result — and expire after IDEMPOTENCY_TTL_DAYS. */
export const IDEMPOTENCY_TTL_DAYS = 30;
const SECRET_RESULT_KEYS = new Set(['secretToken', 'guestToken', 'ownerToken', 'token', 'secret', 'password', 'privateKey']);
export function redactSecrets(value) {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    const out = {};
    let redacted = false;
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_RESULT_KEYS.has(k) && typeof v === 'string' && v) {
        out[k] = null;
        redacted = true;
      } else {
        out[k] = redactSecrets(v);
      }
    }
    if (redacted) {
      out.secretTokenRedacted = true;
      out.warning = 'SECRET_TOKEN_SHOWN_ONCE_IN_ORIGINAL_RESPONSE_ONLY_NOT_STORED';
    }
    return out;
  }
  return value;
}
/** Canonical request-body hash for idempotency binding. Auth fields
 * and the key itself are excluded (a retry may carry the rotated
 * token); everything else must match the original intent exactly. */
export function idempotencyBodyHash(body) {
  const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean);
    if (v && typeof v === 'object') {
      const out = {};
      for (const k of Object.keys(v).sort()) {
        if (['secretToken', 'guestToken', 'ownerToken', 'idempotencyKey'].includes(k)) continue;
        out[k] = clean(v[k]);
      }
      return out;
    }
    return v;
  };
  return sha256Hex(JSON.stringify(clean(body ?? {})));
}
function idempotencyExpired(createdAt) {
  return Date.now() - Date.parse(createdAt) > IDEMPOTENCY_TTL_DAYS * 86400_000;
}
export function idempotencyCheck(db, key, agentId, action, bodyHash = null) {
  if (!key || typeof key !== 'string' || key.length < 1) {
    throw new ApiError('IDEMPOTENCY_KEY_REQUIRED', 400);
  }
  const row = db.prepare('SELECT result_json, body_hash, created_at FROM idempotency_keys WHERE key = ? AND agent_id = ? AND action = ?').get(key, agentId, action);
  if (!row) return { replay: false };
  if (idempotencyExpired(row.created_at)) {
    db.prepare('DELETE FROM idempotency_keys WHERE key = ? AND agent_id = ? AND action = ?').run(key, agentId, action);
    return { replay: false };
  }
  // Legacy rows (pre-body-hash) cannot be verified; accept the replay.
  if (bodyHash && row.body_hash && row.body_hash !== bodyHash) {
    throw new ApiError('IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_BODY', 409,
      'this idempotencyKey was already used with a different request body; use a fresh key for a new intent');
  }
  return { replay: true, result: redactSecrets(JSON.parse(row.result_json)) };
}

export function idempotencyStore(db, key, agentId, action, result, bodyHash = null) {
  db.prepare(
    'INSERT OR IGNORE INTO idempotency_keys (key, agent_id, action, result_json, body_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(key, agentId, action, JSON.stringify(redactSecrets(result)), bodyHash, new Date().toISOString());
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
