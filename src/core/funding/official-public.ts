/** Shared public-only IO: bounded reads, per-instance quotas and server cooldowns. */
import { Agent as HttpsAgent } from 'node:https';
import axios from 'axios';
import { backgroundBookRequestOptions } from '../estimate/books';
import { HistoryQuotaWaitError, HistoryRateLimitError } from './history-collector';

export const CROSSEX_FUNDING_RULES_URL = 'https://api.gateio.ws/api/v4/crossex/rule/symbols';
// This reads the full CrossEx universe, including spot and unsupported coins.
export const CROSSEX_FUNDING_RULES_TIMEOUT_MS = 30_000;

export type PublicRead = (venue: string, url: string, signal: AbortSignal, body?: object, format?: 'binary') => Promise<unknown>;
export interface PublicReadSample {
  venue: string; url: string; status: number; elapsedMs: number;
  headers: Record<string, string>; estimatedWeight: number;
  weights: { minuteUsed: number | null; genericUsed: number | null; minuteLimit: number | null };
}
const QUOTAS: Record<string, [number, number]> = {
  BINANCE: [400, 300_000], ASTER: [30, 60_000], OKX: [8, 2_000], BYBIT: [100, 5_000], HYPERLIQUID: [900, 60_000],
  // Gate public REST: 200 per 10 s per endpoint and IP (x-gate-ratelimit-limit, 2026-11-01); keep half.
  GATE: [100, 10_000],
  // Lighter allows 60 requests per rolling minute per IP for every endpoint
  // (docs.lighter.xyz/developers/reference/rate-limits). History's 3 s spacing
  // stays within 20 of these 30, leaving room for the catalog's order-book reads.
  LIGHTER: [30, 60_000],
  // Kraken public Futures market data endpoints carry zero authenticated cost;
  // keep a conservative 60/min guard across catalog, ticker, and history reads.
  KRAKEN: [60, 60_000],
  // Deribit non-matching public defaults allow 20 req/s (500 credits/req, 50,000 burst);
  // keep a conservative 120/min local guard across instruments and history reads.
  DERIBIT: [120, 60_000],
};
const HEADER_NAMES = ['retry-after', 'x-mbx-used-weight', 'x-mbx-used-weight-1m',
  'x-bapi-limit', 'x-bapi-limit-status', 'x-bapi-limit-reset-timestamp'];

/** Retry-After supports delay-seconds or an HTTP date. No header means no proof. */
export function retryAfterMs(value: string | undefined, now: number): number | null {
  if (!value) return null;
  const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - now;
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export function createOfficialPublicReader(opts: {
  now?: () => number;
  sample?: (s: PublicReadSample) => void;
  crossExRulesDirect?: boolean;
} = {}): PublicRead {
  const now = opts.now ?? Date.now;
  // Use a native agent explicitly so Node's global environment proxy cannot reroute this read.
  const directRulesAgent = opts.crossExRulesDirect ? new HttpsAgent({ keepAlive: true }) : undefined;
  const states = new Map<string, { until: number; used: number; blockedUntil: number; minuteLimit?: number }>();
  return async (venue, url, signal, body, format) => {
    const crossExRules = venue === 'GATE' && url === CROSSEX_FUNDING_RULES_URL;
    const directCrossExRules = crossExRules && directRulesAgent !== undefined;
    // A Gate rate limit on one route must not block requests on the other route.
    const stateKey = directCrossExRules ? CROSSEX_FUNDING_RULES_URL : venue;
    const at = now();
    const [capacity, period] = QUOTAS[venue] ?? [10, 60_000];
    let state = states.get(stateKey);
    if (!state) states.set(stateKey, state = { until: at + period, used: 0, blockedUntil: 0 });
    if (at >= state.until) { state.until = at + period; state.used = 0; }
    // Reserve worst-case response weight before starting concurrent HL requests.
    const weight = venue === 'HYPERLIQUID' ? 45 : 1;
    if (state.blockedUntil > at) throw new HistoryRateLimitError('public-read-cooldown', state.blockedUntil - at);
    if (state.used + weight > capacity) throw new HistoryQuotaWaitError(state.until - at);
    const reservationPeriod = state.until;
    state.used += weight;
    const route = directCrossExRules
      ? { proxy: false as const, httpsAgent: directRulesAgent, maxRedirects: 0 }
      : backgroundBookRequestOptions(url);
    const timeout = crossExRules ? CROSSEX_FUNDING_RULES_TIMEOUT_MS : 10_000;
    const response = await axios.request({ ...route, timeout, method: body ? 'POST' : 'GET',
      url, data: body, signal, validateStatus: () => true, maxContentLength: 16 * 1024 * 1024,
      ...(format === 'binary' ? { responseType: 'arraybuffer', maxRedirects: 0 } : {}) });
    const headers: Record<string, string> = {};
    for (const name of HEADER_NAMES) {
      const value = response.headers[name];
      if (typeof value === 'string' || typeof value === 'number') headers[name] = String(value);
    }
    const data = response.data;
    const actualWeight = venue === 'HYPERLIQUID' ? 20 + (Array.isArray(data) ? Math.ceil(data.length / 20) : 0) : 1;
    // Reserve before concurrent requests, then release unused response weight.
    // A late response must never refund a reservation made in a newer period.
    const adjustment = actualWeight - weight;
    if (adjustment > 0 || state.until === reservationPeriod) state.used += adjustment;
    const numericHeader = (name: string): number | null => {
      const raw = headers[name];
      if (raw === undefined || !/^\d+$/.test(raw)) return null;
      const n = Number(raw);
      return Number.isSafeInteger(n) ? n : null;
    };
    const declared = Array.isArray(data?.rateLimits) ? data.rateLimits.filter((r: any) =>
      r?.rateLimitType === 'REQUEST_WEIGHT' && r.interval === 'MINUTE' && r.intervalNum === 1
      && Number.isSafeInteger(r.limit) && r.limit > 0).map((r: any) => r.limit as number) : [];
    if (declared.length) state.minuteLimit = Math.min(state.minuteLimit ?? Infinity, ...declared);
    const weights = { minuteUsed: numericHeader('x-mbx-used-weight-1m'), genericUsed: numericHeader('x-mbx-used-weight'),
      minuteLimit: state.minuteLimit ?? null };
    // Minute weight is NOT the Binance fundingRate/fundingInfo 500/5min
    // request counter. Only compare it to a separately declared minute cap.
    if (weights.minuteUsed !== null && weights.minuteLimit !== null && weights.minuteUsed >= weights.minuteLimit * 0.8) {
      state.blockedUntil = Math.max(state.blockedUntil, now() + 60_000);
    }
    opts.sample?.({ venue, url, status: response.status, elapsedMs: now() - at, headers, estimatedWeight: actualWeight, weights });
    const code = data?.retCode ?? data?.code;
    const message = typeof data === 'string' ? data : [data?.retMsg, data?.msg, data?.error].filter((v) => typeof v === 'string').join(' ');
    const bybitIpLimit = venue === 'BYBIT' && response.status === 403 && /access too frequent/i.test(message);
    const limited = response.status === 429 || response.status === 418 || code === 10006 || code === 10429
      || code === -1003 || code === '50011' || code === '50040' || bybitIpLimit;
    const delay = retryAfterMs(headers['retry-after'], now());
    const reset = Number(headers['x-bapi-limit-reset-timestamp']);
    if (limited || delay !== null || headers['x-bapi-limit-status'] === '0') {
      const binanceFamily = venue === 'BINANCE' || venue === 'ASTER';
      const ban = binanceFamily && (response.status === 418 || code === -1003) ? message.match(/\bbanned until\s+(\d+)\b/i) : null;
      const bannedUntil = Number(ban?.[1]);
      const serverDelay = Math.max(delay ?? 0, Number.isSafeInteger(reset) ? reset - now() : 0,
        Number.isSafeInteger(bannedUntil) ? bannedUntil - now() : 0);
      // Missing ban telemetry is not evidence of a short ban. Use the documented
      // maximum for Binance/Aster 418s, not a promise that every ban lasts 3 days.
      let fallback = 60_000;
      if (response.status === 418 && binanceFamily) fallback = 3 * 86_400_000;
      else if (venue === 'BINANCE' && (response.status === 429 || code === -1003)) fallback = 300_000;
      const exhausted = limited || headers['x-bapi-limit-status'] === '0';
      let minimum = exhausted ? 60_000 : 0;
      if (exhausted && serverDelay <= 0) minimum = fallback;
      const cooldown = Math.max(serverDelay, minimum, bybitIpLimit ? 600_000 : 0);
      state.blockedUntil = Math.max(state.blockedUntil, now() + cooldown);
      if (limited) throw new HistoryRateLimitError('official-rate-limit', cooldown);
    }
    if (response.status < 200 || response.status >= 300) throw new Error(`official-http-${response.status}`);
    return data;
  };
}
