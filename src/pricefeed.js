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
// E-4 (AGENTEX-002, chat 112): the services layer throttles refreshes
// via the stored pending price's freshness (a stored feed price
// younger than the 5-minute cache TTL is reused, so at most one
// fetch per 5 minutes per process lands on the API); the in-memory
// cache below is kept for direct callers and single-flight fetches.
// Every successful observation is ALSO recorded as a TWAP sample in
// board_meta (see services.recordFeedSample) — the stored pending
// price in board_meta is the durable record.

export const PRICE_FEED_MINT = '2ujHNz3MaaDXPxXqxawNwy3SxuAifYcgMohAyHuMpump';
export const PRICE_FEED_DEXSCREENER_URL = `https://api.dexscreener.com/latest/dex/tokens/${PRICE_FEED_MINT}`;
export const PRICE_FEED_PUMPFUN_URL = `https://frontend-api.pump.fun/coins/${PRICE_FEED_MINT}`;
export const PRICE_FEED_JUPITER_URL = `https://lite-api.jup.ag/price/v3?ids=${PRICE_FEED_MINT}`;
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
 * fetchedAt, pairAddress, aggregation, liquidityUsd, volume24hUsd }
 * or null when every source failed (callers decide what that means —
 * never throws for a feed outage). `fetchImpl` is injectable for
 * tests; it defaults to the global fetch.
 * E-4 (2026-12-11, owner-adopted): the price carries its INDEX —
 * pairAddress is the Dexscreener pair the quote came from (null on
 * the pump.fun market-cap fallback, which has no pair), aggregation
 * is 'spot' PER OBSERVATION (Dexscreener priceUsd is a spot quote;
 * the market-cap fallback is spot-derived too), and fetchedAt is the
 * UTC snapshot time of the observation. services.js medians these
 * observations into the TWAP the season actually uses (aggregation
 * 'twap' — see services.computeTwapMedian), so no single spot print
 * ever moves a tier on its own.
 * E-4 safeguard 1 (AGENTEX-002, chat 112): liquidityUsd is the
 * pair's USD liquidity (Dexscreener OMITS liquidity for pump.fun
 * pairs — null, not 0 — and the tier-change floor skips the liquidity
 * leg when it is missing); volume24hUsd is the pair's 24h USD volume
 * (missing = the floor fails). The pump.fun fallback has neither. */
export async function fetchLivePrice({ fetchImpl = fetch } = {}) {
  const fetchedAt = new Date().toISOString();
  // Primary: Dexscreener pump.fun pair.
  try {
    const data = await fetchJson(priceFeedUrl(), fetchImpl);
    const pairs = Array.isArray(data?.pairs) ? data.pairs : [];
    const pump = pairs.find((p) => p?.dexId === 'pumpfun' && validPriceString(p?.priceUsd));
    const any = pump ?? pairs.find((p) => validPriceString(p?.priceUsd));
    const priceUsd = validPriceString(any?.priceUsd);
    if (priceUsd) {
      const liq = Number(any?.liquidity?.usd);
      const vol24 = Number(any?.volume?.h24);
      return { priceUsd, source: 'dexscreener', fetchedAt, pairAddress: any?.pairAddress ?? null, aggregation: 'spot', liquidityUsd: Number.isFinite(liq) ? liq : null, volume24hUsd: Number.isFinite(vol24) ? vol24 : null };
    }
    console.error('pricefeed dexscreener: no usable pair in response');
  } catch (e) {
    console.error('pricefeed dexscreener failed:', e?.message ?? e);
  }
  // Fallback 1 (2026-12-12, chat 278): Jupiter price API. Dexscreener
  // started returning pairs:null for this mint and the pump.fun front
  // API returns 530, which left priceNextSeason stale >60min; Jupiter
  // still quotes the pump.fun pool (usdPrice + liquidity, no 24h
  // volume — the tier-change volume floor then fails closed, same as
  // the pump.fun fallback below).
  try {
    const data = await fetchJson(PRICE_FEED_JUPITER_URL, fetchImpl);
    const q = data?.[PRICE_FEED_MINT];
    const price = Number(q?.usdPrice);
    if (Number.isFinite(price) && price > 0) {
      const liq = Number(q?.liquidity);
      return { priceUsd: String(price), source: 'jupiter', fetchedAt, pairAddress: null, aggregation: 'spot', liquidityUsd: Number.isFinite(liq) ? liq : null, volume24hUsd: null };
    }
    console.error('pricefeed jupiter: no usable usdPrice in response');
  } catch (e) {
    console.error('pricefeed jupiter failed:', e?.message ?? e);
  }
  // Fallback 2: pump.fun front API — usd_market_cap / 1e9 total supply.
  // Best-effort only (observed Cloudflare 530 from some networks).
  try {
    const data = await fetchJson(PRICE_FEED_PUMPFUN_URL, fetchImpl);
    const mc = Number(data?.usd_market_cap);
    if (Number.isFinite(mc) && mc > 0) {
      const price = mc / 1_000_000_000;
      if (Number.isFinite(price) && price > 0) {
        return { priceUsd: String(price), source: 'pumpfun', fetchedAt, pairAddress: null, aggregation: 'spot', liquidityUsd: null, volume24hUsd: null };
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
