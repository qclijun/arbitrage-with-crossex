import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import type { FundingReceipt } from '../api/fundingIntents';
import type { FundingBoard } from '../api/fundingOpportunities';
import type {
  AccountInterest,
  ApiMeta,
  AssetViewResponse,
  BookTouch,
  BorosCollateralResponse,
  BorosPairContext,
  CrossexAccount,
  PositionsResponse,
  RebalanceView,
  TelegramInfo,
} from '../api/types';

const EMPTY_ACCOUNT: CrossexAccount = {
  marginBalance: '0',
  availableMargin: '0',
  initialMargin: '0',
  maintenanceMargin: '0',
  initialMarginRate: '9.99',
  maintenanceMarginRate: '9.99',
  accountMode: 'CROSS_MARGIN',
  positionMode: 'ONE_WAY',
  assets: [],
};

const EMPTY_FUNDING_BOARD: FundingBoard = {
  snapshotId: null,
  days: 30,
  compareDays: 7,
  candidateCount: 0,
  matched: 0,
  rankedCount: 0,
  offset: 0,
  limit: 50,
  evaluatedAt: 0,
  rankingId: '',
  rankingChanged: false,
  rows: [],
  options: { underlyings: [], venues: [] },
  history: {
    state: 'cold',
    snapshotId: null,
    cutoff: null,
    cutoffBehind: null,
    publishedAt: null,
    restored: null,
    refreshing: false,
    lastRound: null,
    persistence: { restore: null, lastSave: null },
  },
  recordDiagnostics: { legs: 0, gaps: 0, retriedGaps: 0, conflictingSettlements: 0 },
  contracts: { state: 'cold', at: null, lastAttempt: null, count: 0, unpaired: [] },
  feeds: [],
  admission: null,
};

/** Shared msw server — tests add handlers per-case with server.use(...). */
export const server = setupServer(
  http.get('/api/health', () => HttpResponse.json(env({ status: 'ok' }))),
  http.get('/api/account', () => HttpResponse.json(env(EMPTY_ACCOUNT))),
  http.get('/api/account/interest', () =>
    HttpResponse.json(env<AccountInterest>({ account: EMPTY_ACCOUNT, buckets: null })),
  ),
  http.get('/api/positions', () => HttpResponse.json(env<PositionsResponse>({ positions: [], exposure: [] }))),
  http.get('/api/books/:symbol', ({ params }) =>
    HttpResponse.json(env<BookTouch>({ symbol: String(params.symbol), bestBid: 2499, bestAsk: 2501, mid: 2500 })),
  ),
  http.get('/api/boros/margin/:address', () => HttpResponse.json(env({ borosMargin: [] }))),
  http.get('/api/boros/pair/context', () =>
    HttpResponse.json(
      env<BorosPairContext>({
        markets: [],
        spreadMarkets: [],
        crossByToken: [],
        isolatedByMarket: [],
        defaultSlippageApr: 0.0025,
        maxSlippageApr: 0.1,
      }),
    ),
  ),
  http.get('/api/boros/collateral', ({ request }) =>
    HttpResponse.json(
      env<BorosCollateralResponse>({
        address: new URL(request.url).searchParams.get('address') ?? '',
        accountId: 0,
        observedAt: Date.now(),
        stale: false,
        tokens: [],
      }),
    ),
  ),
  http.get('/api/asset-view/:address', () =>
    HttpResponse.json(
      env<AssetViewResponse>({
        sinceSec: 0,
        nowSec: Math.floor(Date.now() / 1000),
        defaultSinceSec: null,
        assets: [],
        borosMargin: [],
        supportedCoins: [],
        earliestSec: null,
        coverage: {
          settlementsFromSec: 0,
          perpClosedFromSec: 0,
          borosTxnsComplete: true,
          borosPositionsComplete: true,
          backfilling: false,
        },
        warnings: [],
      }),
    ),
  ),
  http.get('/api/funding/opportunities', () => HttpResponse.json(env(EMPTY_FUNDING_BOARD))),
  http.get('/api/funding/intents', () => HttpResponse.json(env<FundingReceipt[]>([]))),
  http.get('/api/funding/settlements', () => HttpResponse.json(env({
    evaluatedAt: Date.now(), snapshotId: null, offset: 0, limit: 20, matched: 0,
    options: { underlyings: [], venues: [] }, rows: [],
  }))),
  http.get('/api/telegram', () =>
    HttpResponse.json(
      env<TelegramInfo>({ connected: false, state: 'none', settings: null, lastSyncAt: null, lastSyncError: null }),
    ),
  ),
  http.get('/api/boros/agent', () =>
    HttpResponse.json(
      env({
        configured: false,
        root: null,
        rootMasked: null,
        accountId: null,
        expiry: null,
        expired: false,
        canProvision: true,
      }),
    ),
  ),
  // Default: no rebate. A rebated-account case overrides this with server.use.
  http.get('/api/boros/rebate', () => HttpResponse.json(env(null))),
  http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: {}, legSince: {} }))),
  http.get('/api/rebalance', async () => {
    const { makeRebalanceView } = await import('./fixtures');
    return HttpResponse.json(env<RebalanceView>(makeRebalanceView()));
  }),
  // Default: no TWAP. A case with one serves it with twapHandler.
  http.get('/api/twap', () => HttpResponse.json(env({ jobs: [] }))),
  http.post('/api/asset-prefs/import', () => HttpResponse.json(env({}))),
  // Default: data sharing off, nothing locking it, already answered (no one-time card).
  http.get('/api/sharing', () => HttpResponse.json(env({ on: false, saved: false, locked: null, asked: true, lastSentAt: null, lastError: null }))),
);

/** Wrap data in the backend's success envelope. */
export function env<T>(data: T, meta: Partial<ApiMeta> = {}): { ok: true; data: T; meta: ApiMeta } {
  return { ok: true, data, meta: { ts: Date.now(), ...meta } };
}
