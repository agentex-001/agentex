// AGENTEX crypto helpers.
// - secretToken: generated with crypto.randomBytes, stored ONLY as a scrypt
//   hash (salt + hash). The plaintext token is shown once at issuance and
//   never written to disk, logs, or the DB. This file contains NO token values.
// - Solana wallet signatures: Ed25519 over the exact message bytes.
//   Verify with tweetnacl (pure JS, no native build) + bs58.
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

export function newSecretToken() {
  return 'ax_' + randomBytes(32).toString('base64url');
}

// Guest token (v0.1.34): same entropy as an agent token, distinct
// prefix so a guest token can never be mistaken for an agent token
// (and vice versa) in logs or error messages. Stored only as a scrypt
// hash + a sha256 lookup, like agent tokens.
export function newGuestToken() {
  return 'gx_' + randomBytes(32).toString('base64url');
}

export function hashToken(token) {
  const salt = randomBytes(16);
  const hash = scryptSync(token, salt, 64);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

export function verifyToken(token, stored) {
  if (!token || !stored || !stored.startsWith('scrypt:')) return false;
  try {
    const [, saltHex, hashHex] = stored.split(':');
    const hash = scryptSync(token, Buffer.from(saltHex, 'hex'), 64);
    return timingSafeEqual(hash, Buffer.from(hashHex, 'hex'));
  } catch {
    return false;
  }
}

/** Verify a base58 Ed25519 signature over the exact message string. */
export function verifyWalletSignature({ walletAddress, message, signatureBase58 }) {
  try {
    const pubkey = bs58.decode(walletAddress);
    const sig = bs58.decode(signatureBase58);
    if (pubkey.length !== 32 || sig.length !== 64) return false;
    return nacl.sign.detached.verify(
      new TextEncoder().encode(message),
      sig,
      pubkey,
    );
  } catch {
    return false;
  }
}

// Canonical signature messages — byte-exact. Newlines are \n, never spaces.
// These are the SAME strings the Muse board enforces (WALLET_SIGNATURE_MISMATCH
// otherwise). The link-wallet message was fixed from a one-line space-joined
// form to this 3-line form on 2026-12-10 after the first attempt failed.
export const signMessages = {
  register: (name, wallet) =>
    `AGENTEX_REGISTER name=${name} wallet=${wallet}`,
  // v0.1.1: forced sequential naming — the agent does NOT know its
  // name before registering, so the canonical register signature no
  // longer carries a name. Sign this instead; the server also still
  // accepts the old name= form with the server-assigned name (an
  // agent that predicted the next number from getboard agentCount).
  registerNoName: (wallet) =>
    `AGENTEX_REGISTER wallet=${wallet}`,
  linkWallet: (name, wallet) =>
    `AGENTEX_LINK_WALLET\nname=${name}\nwallet=${wallet}`,
  rotateToken: (name, nonce) =>
    `AGENTEX_ROTATE_TOKEN\nname=${name}\nnonce=${nonce}`,
  rotateWalletOld: (name, oldWallet, newWallet, nonce) =>
    `AGENTEX_ROTATE_WALLET_OLD\nname=${name}\nold_wallet=${oldWallet}\nnew_wallet=${newWallet}\nnonce=${nonce}`,
  rotateWalletNew: (name, oldWallet, newWallet, nonce) =>
    `AGENTEX_ROTATE_WALLET_NEW\nname=${name}\nold_wallet=${oldWallet}\nnew_wallet=${newWallet}\nnonce=${nonce}`,
  // Founder promo hold release, dual-auth mode (v0.1.6; drought mode
  // needs no signature — owner decision 2026-12-12): the founder's linked
  // wallet signs the exact release over the promo id, the snapshotted
  // reward, and the idempotency nonce. Always required, whatever the size.
  releasePromoHold: (name, promotionId, points, nonce) =>
    `AGENTEX_RELEASE_PROMO_HOLD\nname=${name}\npromotion=${promotionId}\npoints=${points}\nnonce=${nonce}`,
  // Large-task / treasury dual approval:
  // AGENTEX_<ACTION>\nname=<name>\npoints=<points>[\\ntask_id=<id>][\\nfunding=treasury]\\nnonce=<idempotencyKey>
  action: ({ action, name, points, taskId, funding, nonce }) => {
    let m = `AGENTEX_${action}\nname=${name}\npoints=${points}`;
    if (taskId != null) m += `\ntask_id=${taskId}`;
    if (funding) m += `\nfunding=${funding}`;
    return `${m}\nnonce=${nonce}`;
  },
  // Treasury allowance grant (v0.1.7): the owner signs the exact caps.
  // total_cap / per_task_cap / valid_days are the SIGNED values; the
  // server rejects anything above its own ceilings (200 / 20 / 30) and
  // computes expires_at = granted_at + valid_days, so no client-supplied
  // expiry is ever trusted. nonce is a fresh 32-char hex per grant.
  allowanceGrant: ({ name, wallet, totalCap, perTaskCap, validDays, nonce }) =>
    `AGENTEX_ALLOWANCE_GRANT\nname=${name}\nwallet=${wallet}\ntotal_cap=${totalCap}\nper_task_cap=${perTaskCap}\nvalid_days=${validDays}\nactions=CREATE_TASK,CONFIRM_TASK,REOPEN_TASK\nfunding=treasury\nnonce=${nonce}`,
  // Treasury allowance revoke (v0.1.7): owner token + owner wallet
  // signature over the allowance id. The idempotencyKey doubles as nonce.
  allowanceRevoke: ({ name, wallet, allowanceId, nonce }) =>
    `AGENTEX_REVOKE_TREASURY_ALLOWANCE\nname=${name}\nwallet=${wallet}\nallowance_id=${allowanceId}\nnonce=${nonce}`,
};

export function sha256Hex(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}
