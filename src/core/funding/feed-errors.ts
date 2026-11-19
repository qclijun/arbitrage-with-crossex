import { classifyGateError } from '../errors';

/** Public diagnostics contain only controlled labels, never upstream text or request headers. */
export interface FundingFeedFailure {
  at: number;
  category: string;
  reason: string;
  endpoint?: string;
  httpStatus?: number;
  code?: string;
}

const NETWORK_REASONS: Record<string, string> = {
  ECONNABORTED: 'request timed out', ETIMEDOUT: 'request timed out',
  ENOTFOUND: 'DNS lookup failed', EAI_AGAIN: 'temporary DNS lookup failure',
  ECONNRESET: 'connection reset', ECONNREFUSED: 'connection refused',
  EHOSTUNREACH: 'host unreachable', ENETUNREACH: 'network unreachable',
  ERR_NETWORK: 'network request failed', ERR_CANCELED: 'request cancelled',
  CERT_HAS_EXPIRED: 'TLS certificate expired', UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate verification failed',
  INVALID_RESPONSE: 'missing or invalid requested funding data',
};

function details(err: unknown, timeoutMs?: number): Omit<FundingFeedFailure, 'at'> {
  const e = err as { response?: { status?: unknown }; code?: unknown } | null;
  const status = e?.response?.status;
  const httpStatus = typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
  const code = typeof e?.code === 'string' && Object.hasOwn(NETWORK_REASONS, e.code) ? e.code : undefined;
  const category = code === 'INVALID_RESPONSE' ? 'unknown' : classifyGateError(err).category;
  let reason = httpStatus !== undefined
    ? `HTTP ${httpStatus}${httpStatus === 429 ? ' (rate limited)' : httpStatus === 401 || httpStatus === 403 ? ' (access denied)' : httpStatus >= 500 ? ' (upstream server error)' : ''}`
    : code ? NETWORK_REASONS[code] : 'funding request failed';
  if ((code === 'ECONNABORTED' || code === 'ETIMEDOUT') && timeoutMs !== undefined) reason += ` after ${timeoutMs} ms`;
  return { category, reason, ...(httpStatus !== undefined ? { httpStatus } : {}), ...(code ? { code } : {}) };
}

export class FundingFeedError extends Error {
  readonly details: Omit<FundingFeedFailure, 'at'>;
  readonly response?: { status: number };
  readonly code?: string;

  constructor(url: string, err: unknown, timeoutMs?: number) {
    const failure = details(err, timeoutMs);
    super(failure.reason);
    // Preserve safe transport fields for existing HTTP cooldown/error classifiers.
    if (failure.httpStatus !== undefined) this.response = { status: failure.httpStatus };
    if (failure.code) this.code = failure.code;
    const endpoint = new URL(url);
    // Preserve only the public contract selector; never serialize credentials or other query values.
    const key = endpoint.searchParams.has('instrument_name') ? 'instrument_name' : 'symbol';
    const symbol = endpoint.searchParams.get(key);
    endpoint.username = '';
    endpoint.password = '';
    endpoint.search = '';
    endpoint.hash = '';
    if (symbol && /^[A-Z0-9_-]{1,32}$/.test(symbol)) endpoint.searchParams.set(key, symbol);
    this.details = { ...failure, endpoint: endpoint.toString() };
  }
}

export function fundingFeedFailure(err: unknown, at: number): FundingFeedFailure {
  return { ...(err instanceof FundingFeedError ? err.details : details(err)), at };
}
