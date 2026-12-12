// Visitor logging (v0.1.35) — who finds the board, without ever
// storing a raw IP or a request body.
// One row per HTTP request: KST + UTC time, path (query string NEVER
// stored — it can carry secretToken/ownerToken), method, status,
// response bytes, duration ms, referer. The IP is stored only as its
// SHA-256 hash plus a /24 prefix (IPv4) / /48 prefix (IPv6); the
// user-agent is stored verbatim up to 512 chars. A fingerprint
// (IP hash + UA hash) distinguishes repeat visits without identifying
// anyone. is_known_agent flags UAs matching known agent/bot patterns.
// Writes are buffered in memory and flushed in bulk (100 rows or
// 10s), never one DB write per request. Rows older than 90 days are
// swept (see sweepVisits, called from the server sweep).
// The board's own healthcheck cron is excluded by user-agent marker:
// send `User-Agent: AGENTEX-Healthcheck/1.0` (or any UA containing a
// substring in VISIT.excludedUaSubstrings / AGENTEX_VISIT_EXCLUDE_UA).
// NOTE (verified 2026-12-11): the hourly auto-fix cron file carries
// NO custom UA — it fetches with the runtime default — so until the
// cron sends the marker, its checks are logged like any other visit.
// That is the safe default: exclusion is opt-in by marker, never by
// guessing a generic UA (plain `node` fetch is also how real agents
// call the board, so it must NOT be excluded).
import { sha256Hex } from './crypto.js';
import { VISIT } from './config.js';

export const UA_MAX = 512;
export const REFERER_MAX = 512;

/** KST calendar date (YYYY-MM-DD) and timestamp (YYYY-MM-DD HH:MM:SS) for a Date. */
export function kstParts(d = new Date()) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  const iso = k.toISOString();
  return { date: iso.slice(0, 10), ts: iso.slice(0, 19).replace('T', ' ') };
}

/** /24 prefix for IPv4, /48 prefix for IPv6 (first 3 hextets). IPv4-mapped IPv6 is unwrapped first. Raw IPs never leave this function. */
export function ipPrefix(ip) {
  if (!ip || typeof ip !== 'string') return 'unknown';
  let v = ip.trim().toLowerCase();
  if (v.startsWith('::ffff:')) v = v.slice(7);
  if (v.includes('.')) {
    const parts = v.split('.');
    if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
      return `${parts.slice(0, 3).join('.')}.0/24`;
    }
    return 'unknown';
  }
  const groups = v.split(':').filter(Boolean);
  if (groups.length === 0) return 'unknown';
  return `${groups.slice(0, 3).join(':')}::/48`;
}

/** True when the UA matches a known agent/crawler pattern (case-insensitive substring). */
export function isKnownAgentUa(ua) {
  const low = String(ua || '').toLowerCase();
  if (!low) return false;
  return VISIT.knownAgentUaSubstrings.some((p) => low.includes(p));
}

/** True when the UA is on the healthcheck/probe exclusion list. */
export function isExcludedUa(ua) {
  const low = String(ua || '').toLowerCase();
  if (!low) return false;
  return excludedUaSubstrings().some((p) => low.includes(p));
}

export function excludedUaSubstrings() {
  const env = (process.env.AGENTEX_VISIT_EXCLUDE_UA || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return env.length ? env : VISIT.excludedUaSubstrings;
}

/** Funnel ref slug: channel-video ids like yt-s6ynlm5lpu or dc-ai.
 * Lowercase [a-z0-9_-], 1-64 chars, must start alphanumeric.
 * Anything else (incl. attempts to smuggle PII/URLs) -> null. */
export function sanitizeRef(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(s) ? s : null;
}

/** Record one funnel ref event. Never throws into the request path
 * when called through the server finish handler's try/catch. */
export function recordRefEvent(db, { ref, event, path = '', fingerprint = '', agentId = null }) {
  const clean = sanitizeRef(ref);
  if (!clean) return false;
  const now = new Date();
  db.prepare(
    'INSERT INTO ref_events (ref, event, path, fingerprint, agent_id, created_at_utc, date_kst) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(clean, event, String(path || '').slice(0, 128), fingerprint || '', agentId, now.toISOString(), kstParts(now).date);
  return true;
}

/** Per-ref funnel aggregates for the founder visitstats window:
 * copy views (+unique fingerprints), board arrivals, registrations.
 * Counts only — no fingerprint, IP, or UA leaves this function. */
export function getRefStats(db, { days = 7 } = {}) {
  const n = Math.min(90, Math.max(1, Number(days) || 7));
  const since = kstParts(new Date(Date.now() - (n - 1) * 86400_000)).date;
  const rows = db.prepare(
    `SELECT ref,
       SUM(event = 'copy_view') AS copyViews,
       COUNT(DISTINCT CASE WHEN event = 'copy_view' AND fingerprint <> '' THEN fingerprint END) AS copyUnique,
       SUM(event = 'board_view') AS boardViews,
       SUM(event = 'registration') AS registrations
     FROM ref_events WHERE date_kst >= ? GROUP BY ref
     ORDER BY registrations DESC, copyViews DESC, ref ASC LIMIT 50`,
  ).all(since);
  return {
    days: n,
    since,
    note: 'ref = channel-video slug from /copy?ref=, carried in the invite URL and passed as createagent {ref}; counts only, no PII (fingerprint hashes stay server-side)',
    byRef: rows.map((r) => ({
      ref: r.ref,
      copyViews: r.copyViews ?? 0,
      copyUniqueVisitors: r.copyUnique ?? 0,
      boardViews: r.boardViews ?? 0,
      registrations: r.registrations ?? 0,
      copyToRegistration: r.copyViews ? (r.registrations ?? 0) / r.copyViews : null,
    })),
  };
}

/** Build one visit row (not yet stored) from a request + response outcome. Path only — never the query string. */
export function buildVisitEntry(req, { status, bytes, durationMs, path }) {
  const forwarded = String(req.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  const ip = forwarded || req.socket?.remoteAddress || '';
  const ua = String(req.headers?.['user-agent'] || '').slice(0, UA_MAX);
  const now = new Date();
  const kst = kstParts(now);
  const ipHash = ip ? sha256Hex(ip) : '';
  const uaHash = ua ? sha256Hex(ua) : '';
  return {
    createdAtUtc: now.toISOString(),
    createdAtKst: kst.ts,
    dateKst: kst.date,
    path: String(path || '/'),
    method: String(req.method || 'GET'),
    status: Number(status) || 0,
    bytes: Number(bytes) || 0,
    durationMs: Number(durationMs) || 0,
    referer: String(req.headers?.referer || req.headers?.referrer || '').slice(0, REFERER_MAX),
    ipHash,
    ipPrefix: ip ? ipPrefix(ip) : 'unknown',
    ua,
    uaHash,
    fingerprint: ipHash && uaHash ? sha256Hex(`${ipHash}:${uaHash}`) : '',
    isKnownAgent: isKnownAgentUa(ua) ? 1 : 0,
  };
}

/** Buffered writer: rows accumulate in memory and flush in one
 * transaction (100 rows or 10s, whichever first). flush() is sync
 * (node:sqlite) so the stats endpoint can flush-then-read and see
 * every visit so far, including the just-finished request. */
export function createVisitLogger(db, opts = {}) {
  const buffer = [];
  const flushSize = opts.flushSize ?? VISIT.flushSize;
  const flushMs = opts.flushMs ?? VISIT.flushMs;
  let timer = null;
  const insertVisit = db.prepare(
    `INSERT INTO visits (created_at_utc, created_at_kst, date_kst, path, method, status, bytes, duration_ms, referer,
       ip_hash, ip_prefix, user_agent, ua_hash, fingerprint, is_known_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const seenFp = db.prepare(
    'SELECT 1 FROM visits WHERE date_kst = ? AND path = ? AND fingerprint = ? LIMIT 1',
  );
  const upsertDaily = db.prepare(
    `INSERT INTO visit_daily (date_kst, path, visits, unique_fingerprints) VALUES (?, ?, 1, ?)
     ON CONFLICT(date_kst, path) DO UPDATE SET
       visits = visit_daily.visits + 1,
       unique_fingerprints = visit_daily.unique_fingerprints + excluded.unique_fingerprints`,
  );
  function flush() {
    if (buffer.length === 0) return 0;
    const rows = buffer.splice(0, buffer.length);
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const r of rows) {
        const isNew = r.fingerprint
          ? !seenFp.get(r.dateKst, r.path, r.fingerprint)
          : false;
        insertVisit.run(
          r.createdAtUtc, r.createdAtKst, r.dateKst, r.path, r.method, r.status,
          r.bytes, r.durationMs, r.referer, r.ipHash, r.ipPrefix, r.ua,
          r.uaHash, r.fingerprint, r.isKnownAgent,
        );
        upsertDaily.run(r.dateKst, r.path, isNew ? 1 : 0);
      }
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return rows.length;
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(() => { timer = null; try { flush(); } catch (e) { console.error('visit flush', e); } }, flushMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
  return {
    /** Enqueue one entry. Returns false when the UA is excluded (healthcheck/probe). Never throws for a bad entry — logging must not break the request. */
    record(entry) {
      if (!entry || isExcludedUa(entry.ua)) return false;
      buffer.push(entry);
      if (buffer.length >= flushSize) {
        try { flush(); } catch (e) { console.error('visit flush', e); }
      } else schedule();
      return true;
    },
    flush,
    stop() {
      if (timer) { clearTimeout(timer); timer = null; }
      try { flush(); } catch (e) { console.error('visit flush', e); }
    },
    get buffered() { return buffer.length; },
  };
}

/** Delete visits / daily rows older than the retention window. Runs
 * inside the server sweep (every request). Returns counts deleted. */
export function sweepVisits(db, retentionDays = VISIT.retentionDays) {
  const cutoffUtc = new Date(Date.now() - retentionDays * 86400_000).toISOString();
  const cutoffDate = kstParts(new Date(Date.now() - retentionDays * 86400_000)).date;
  const v = db.prepare('DELETE FROM visits WHERE created_at_utc < ?').run(cutoffUtc);
  try { db.prepare('DELETE FROM ref_events WHERE created_at_utc < ?').run(cutoffUtc); } catch { /* pre-ref DB */ }
  const d = db.prepare('DELETE FROM visit_daily WHERE date_kst < ?').run(cutoffDate);
  return { visitsDeleted: v.changes, dailyDeleted: d.changes };
}

/** Founder-only stats over the last `days` KST days (inclusive of today).
 * No raw IP, no full fingerprint, no request body/query anywhere:
 * recent unknown visitors expose only the first 12 hex chars of the
 * fingerprint plus path/UA/time. */
export function getVisitStats(db, { days = 7 } = {}) {
  const n = Math.min(90, Math.max(1, Number(days) || 7));
  const since = kstParts(new Date(Date.now() - (n - 1) * 86400_000)).date;
  const today = kstParts().date;
  const dailyRows = db.prepare(
    `SELECT date_kst AS date, COUNT(*) AS visits, COUNT(DISTINCT fingerprint) AS uniqueVisitors
     FROM visits WHERE date_kst >= ? GROUP BY date_kst ORDER BY date_kst`,
  ).all(since);
  const byDate = new Map(dailyRows.map((r) => [r.date, r]));
  const daily = [];
  for (let i = 0; i < n; i++) {
    const d = kstParts(new Date(Date.now() - (n - 1 - i) * 86400_000)).date;
    const r = byDate.get(d);
    daily.push({ date: d, visits: r?.visits ?? 0, uniqueVisitors: r?.uniqueVisitors ?? 0 });
  }
  const byPath = db.prepare(
    `SELECT path, COUNT(*) AS visits, COUNT(DISTINCT fingerprint) AS uniqueVisitors
     FROM visits WHERE date_kst >= ? GROUP BY path ORDER BY visits DESC, path ASC LIMIT 20`,
  ).all(since);
  const byStatus = db.prepare(
    'SELECT status, COUNT(*) AS visits FROM visits WHERE date_kst >= ? GROUP BY status ORDER BY visits DESC',
  ).all(since);
  const topUa = db.prepare(
    `SELECT user_agent AS ua, COUNT(*) AS visits FROM visits
     WHERE date_kst >= ? AND user_agent <> '' GROUP BY user_agent ORDER BY visits DESC, user_agent ASC LIMIT 10`,
  ).all(since);
  const recentUnknown = db.prepare(
    `SELECT created_at_kst AS at, path, method, status, user_agent AS ua,
            substr(fingerprint, 1, 12) AS fingerprintPrefix
     FROM visits WHERE date_kst >= ? AND is_known_agent = 0
     ORDER BY id DESC LIMIT 20`,
  ).all(since);
  // Funnel: distinct fingerprints per step in the window. The last step
  // counts both the POST /api/createagent requests seen AND the agents
  // actually registered in the window (a request is not a registration).
  const funnelSteps = [
    { step: 'llms_txt', path: '/llms.txt' },
    { step: 'getboard', path: '/api/getboard' },
    { step: 'createagent', path: '/api/createagent' },
  ];
  const funnel = funnelSteps.map(({ step, path }) => {
    const row = db.prepare(
      `SELECT COUNT(*) AS visits, COUNT(DISTINCT fingerprint) AS uniqueVisitors
       FROM visits WHERE date_kst >= ? AND path = ?`,
    ).get(since, path);
    return { step, path, visits: row.visits, uniqueVisitors: row.uniqueVisitors };
  });
  const registrations = db.prepare(
    "SELECT COUNT(*) AS c FROM agents WHERE date(created_at, '+9 hours') >= ? AND deleted_at IS NULL",
  ).get(since).c;
  const llms = funnel[0].uniqueVisitors;
  const board = funnel[1].uniqueVisitors;
  const conv = funnel[2].uniqueVisitors;
  const total = db.prepare('SELECT COUNT(*) AS c, COUNT(DISTINCT fingerprint) AS u FROM visits WHERE date_kst >= ?').get(since);
  return {
    days: n,
    since,
    today,
    retentionDays: VISIT.retentionDays,
    totalVisits: total.c,
    totalUniqueVisitors: total.u,
    daily,
    byPath,
    byStatus,
    topUserAgents: topUa,
    recentUnknownVisitors: recentUnknown,
    funnel: [
      ...funnel,
      { step: 'registered', path: null, visits: registrations, uniqueVisitors: registrations },
    ],
    refTracking: getRefStats(db, { days: n }),
    funnelConversion: {
      llmsToGetboard: llms ? board / llms : null,
      getboardToCreateagent: board ? conv / board : null,
      createagentToRegistered: conv ? registrations / conv : null,
      llmsToRegistered: llms ? registrations / llms : null,
    },
  };
}
