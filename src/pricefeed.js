// Live AGENTEX price feed (2026-12-11): the server fetches the token
// price from the pump.fun pair instead of the owner typing it by hand
// every season. Primary source is the Dexscreener pump.fun pair API;
// the pump.fun front API is a best-effort fallback (it has returned
// Cloudflare 530s from some networks, so it is never relied on alone).
// A fetch failure is NEVER fatal: callers fall back to a stored price
// or refuse with PRICE_NOT_SET, exactly as before the feed existed.
//
// Enabling: on by default in production. Disabled when the Solana
// client runs in mock mode (tests) unless AGENTEX_PRICE_FEED_ENABLED=1
// forces it on, and AGENTEX_PRICE_FEED_DISABLED=1 forces it off.
// AGENTEX_PRICE_FEED_URL overrides the Dexscreener endpoint (tests
// point it at a local stub server).
// The module keeps a 5-minute in-memory cache so a burst of getboard
// calls never hammers the API; the cache is per-process and never
// persisted — the stored pending price in board_meta is the durable
// record (see services.maybeRefreshPendingPrice).

export const PRICE_FEED_MINT = '2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump';
export const PRICE_FEED_DEXSCREENER_URL = `https://api.dexscreener.com/latest/dex/tokens/${PRICE_FEED_MINT}`;
export const PRICE_FEED_PUMPFUN_URL = `https://frontend-api.pump.fun/coins/${PRICE_FEED_MINT}`;
export const PRICE_FEED_TIMEOUT_MS = 5000;
export const PRICE_FEED_CACHE_TTL_MS = 5 * 60 * 1000;

export function isPriceFeedEnabled() {
  if (process.env.AGENTEX_PRICE_FEED_ENABLED === '1') return true;
  if (process.env.AGENTEX_PRICE_FEED_DISABLED === '1') return false;
  return process.env.AGENTEX_RPC_MODE !== 'mock';
}

export function priceFeedUrl() {
  return process.env.AGENTEX_PRICE_FEED_URL || PRICE_FEED_DEXSCREENER_URL;
}

const PRICE_RE = /^\d+(\.\d+)?$/;
function validPriceString(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!PRICE_RE.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return s;
}

async function fetchJson(url, fetchImpl, timeoutMs = PRICE_FEED_TIMEOUT_MS) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** Fetch the live AGENTEX price. Returns { priceUsd, source,
 * fetchedAt } or null when every source failed (callers decide what
 * that means — never throws for a feed outage). `fetchImpl` is
 * injectable for tests; it defaults to the global fetch. */
export async function fetchLivePrice({ fetchImpl = fetch } = {}) {
  const fetchedAt = new Date().toISOString();
  // Primary: Dexscreener pump.fun pair.
  try {
    const data = await fetchJson(priceFeedUrl(), fetchImpl);
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    const pump = pairs.find((p) => p?.dexId === 'pumpfun' && validPriceString(p?.priceUsd));
    const any = pump ?? pairs.find((p) => validPriceString(p?.priceUsd));
    const priceUsd = validPriceString(any?.priceUsd);
    if (priceUsd) return { priceUsd, source: 'dexscreener', fetchedAt };
    console.error('pricefeed dexscreener: no usable pair in response');
  } catch (e) {
    console.error('pricefeed dexscreener failed:', e?.message ?? e);
  }
  // Fallback: pump.fun front API — usd_market_cap / 1e9 total supply.
  // Best-effort only (observed Cloudflare 530 from some networks).
  try {
    const data = await fetchJson(PRICE_FEED_PUMPFUN_URL, fetchImpl);
    const mc = Number(data?.usd_market_cap);
    if (Number.isFinite(mc) && mc > 0) {
      const price = mc / 1_000_000_000;
      if (Number.isFinite(price) && price > 0) {
        return { priceUsd: String(price), source: 'pumpfun', fetchedAt };
      }
    }
    console.error('pricefeed pumpfun: no usable usd_market_cap in response');
  } catch (e) {
    console.error('pricefeed pumpfun failed:', e?.message ?? e);
  }
  return null;
}

// ---- 5-minute in-memory cache (per process, never persisted) ----
let cached = null;
let cachedAt = 0;
let inFlight = null;

export function getCachedLivePrice() {
  if (cached && Date.now() - cachedAt < PRICE_FEED_CACHE_TTL_MS) return cached;
  return null;
}

/** Refresh the cache (single-flight). Returns the fetched price or
 * null. Never throws. */
export async function refreshLivePrice({ fetchImpl = fetch } = {}) {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const live = await fetchLivePrice({ fetchImpl });
      if (live) {
        cached = live;
        cachedAt = Date.now();
      }
      return live;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Test hook: clear the cache. */
export function __clearPriceFeedCache() {
  cached = null;
  cachedAt = 0;
}
