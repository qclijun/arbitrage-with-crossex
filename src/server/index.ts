/** Server entry point: `tsx src/server/index.ts`. Binds to loopback only.
 *
 * This is the LOCAL terminal: it holds the user's Gate API keys, owns the
 * SQLite ledger, and runs the reconcile loop. The public marketing site and the
 * shared-position page live in a separate repo (arbitrage-landing) and share no
 * code with this one. */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { fetchBorosMarkets, resolveBorosFetch, resolveCollateralPricesUsd, setClientTagContext } from '../core/boros/client';
import { gateProxy, makeClientsIfConfigured, requireClients, type Clients } from '../core/clients';
import { Store } from '../engine/db';
import { isSqliteLockError } from '../engine/ledger/sqlite';
import { LedgerRefusal } from '../engine/ledger/version';
import { EngineObservation } from '../engine/observation';
import { startLoop, type LoopDeps } from '../engine/loop';
import { claimReader } from './claim-reads';
import { gateVenue } from '../engine/venueGate';
import type { Clock, VenuePort } from '../engine/types';
import { buildApp } from './app';
import { createOfficialFundingCatalog } from '../core/funding/official-catalog';
import { FUNDING_ASSETS } from '../core/coins';
import { DISABLED_VENUES } from '../core/venues';
import { parseRuleSymbols } from '../core/funding/contract-identity';
import { createOfficialHistorySources } from '../core/funding/official-history';
import {
  CROSSEX_FUNDING_RULES_TIMEOUT_MS, CROSSEX_FUNDING_RULES_URL, createOfficialPublicReader,
} from '../core/funding/official-public';
import { safeHistoryErrorDetail } from '../core/funding/history-collection';
import { createFundingServices } from './funding/services';
import { openFundingHistoryStore } from './funding/history-store';
import { openBookSampling } from './funding/book-samples';
import { warmLighterMarkets } from '../core/estimate/books';
import { createSignedTransports } from './signed-transports';
import { readBorosAgentConfig } from './borosAgent';
import { makeBorosApiOrderClient } from '../core/boros/borosApi';
import type { BorosOrderClient } from '../core/boros/orders';
import { TtlCache, TTL } from './cache';
import { readOrCreateApiToken } from './authToken';
import { InterestFile } from './interestLedger';
import { JobFile, TransferFile } from './rebalanceJob';
import { needsAwake, startKeepAwake } from './keepAwake';
import { runStatuses } from './runLocks';
import { sleepHaltSliced } from './rebalance/legSlices';
import type { TwapRunDeps } from './rebalance/runCtx';
import { migrateTwapOut, TwapStore } from './twap/twapJob';
import { bootHaltTwap, sleepHaltTwap, SleepWatch, type TwapEngineDeps } from './twap/twapRunner';
import { tokenizedIndexHtml } from './spa';
import { restrictToOwner } from './secretFile';
import { botBaseUrl, createBotClient } from './telegram/botClient';
import { createTelegramLink } from './telegram/link';
import { TelegramStatus } from './telegram/status';
import { createRollProbe } from './telegram/rollProbe';
import { currentRebateClient } from './borosRebate';
import { createTelegramSync, readTriggerCoins } from './telegram/sync';
import { assetViewBuilderFor } from './routes/assetView';
import { createAttributionCollector } from './routes/attribution';
import { configuredRoot, createPairPricer } from './routes/borosPair';
import { readInstallInfo, readLocalVersion } from './version';
import { readEngineConfig, signedPoolOptions } from './engineConfig';
import { readAgentApproval } from './borosAgentApproval';
import { createSharingService } from './sharing/service';
import { createReconciler, type Reconciler } from './sharing/reconcile';
import { reconcileSources } from './sharing/reconcileSources';
import { type SnapshotReader, snapshotReaderFor } from './sharing/snapshot';

const port = Number(process.env.PORT ?? 6688);
// Loopback only, always: this server exposes a credentialed trading API and
// must never be reachable off the machine that runs it.
const host = '127.0.0.1';

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
// Overridable so installed deployments can keep user data outside the app dir
// (which updates wipe). Defaults preserve the repo-rooted dev layout.
const dataDir = process.env.ARB_DATA_DIR
  ? path.resolve(process.env.ARB_DATA_DIR)
  : path.join(repoRoot, 'data');
const envPath = process.env.DOTENV_CONFIG_PATH
  ? path.resolve(process.env.DOTENV_CONFIG_PATH)
  : path.join(repoRoot, '.env');
/** True when the .env sits in a config dir an installer chose, so tightening
 * that DIRECTORY is hardening rather than clobbering someone's checkout. */
const hardenConfigDir = Boolean(process.env.DOTENV_CONFIG_PATH);

// The .env holds the live-money Gate secret. The credentials route writes it 0600,
// but an .env created another way (hand-edited, an older install, a permissive
// umask) can be group/world-readable — re-assert owner-only on every boot.
{
  // restrictToOwner, not chmod: on Windows the mode bits are ignored outright,
  // so the key file would just inherit its parent directory's ACL.
  //
  // The FILE always. Its PARENT only when the .env lives in a dedicated config
  // dir — i.e. when DOTENV_CONFIG_PATH is set, which only the installed
  // layouts do (the LaunchAgent plist / the generated Windows runner). In a
  // source checkout the .env's parent IS the repo root, and hardening that is
  // not protection, it is damage: chmod 0700 on the whole checkout, and on
  // Windows an inheritance strip plus a walk of every file in it.
  if (hardenConfigDir) restrictToOwner(path.dirname(envPath));
  restrictToOwner(envPath);
}

/** Mutable so the credentials service can hot-swap keys without a restart.
 * Null until the user configures keys (first-run setup guide in the web UI) —
 * a fresh install runs fine with no .env, and every credentialed code path
 * throws not-configured until the keys arrive. */
const clientsRef: { current: Clients | null } = {
  current: makeClientsIfConfigured(),
};
const getClients = () => requireClients(clientsRef.current);
// The engine's pool (off unless engine-config.json signedPool is enabled; configured once at boot
// below) and the funding preview/acceptance reads' own pool, retired and closed together.
const signedTransports = createSignedTransports(getClients, gateProxy);
const engineTransport = signedTransports.engine;

// Stamp the version onto every Boros API request, and mark this user "active" when credentials are
// already configured. The credentials route flips active:true on a later
// hot-swap. Core reads neither fs nor env, so the server injects both here.
setClientTagContext({ version: readLocalVersion(repoRoot), active: Boolean(clientsRef.current) });

// The engine: SQLite ledger + reconcile loop.
let engine: { store: Store; venue: VenuePort; clock: Clock; wake?: () => void } | undefined;
let loopDeps: LoopDeps | undefined;
const bootEngine = (store: Store) => ({
  store,
  engineWake: () => engine?.wake?.(),
  createChild: () => Promise.reject(new Error('A slice cannot start while the server boots.')),
  now: Date.now,
  readFees: () => Promise.resolve({}),
});
const slicedBootDeps = (store: Store): TwapRunDeps => ({ ...bootEngine(store), jobs: rebalanceJobs });
// One sleep watch for the boot's sleep halt and the TWAP loops: a halt that
// forgets a TWAP's last pass forgets it for the loop that resumes it too.
const twapWatch = new SleepWatch();
const twapBootDeps = (store: Store): TwapEngineDeps => ({ ...bootEngine(store), jobs: twapJobs, watch: twapWatch });
const rebalanceJobs = new JobFile(dataDir);
const twapJobs = new TwapStore(dataDir);
const keepAwake: { current: ReturnType<typeof startKeepAwake> | null } = { current: null };
{
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // The store's EXCLUSIVE lock doubles as the single-instance guard: a second
  // process (e.g. a dev run beside the LaunchAgent service) fails here, BEFORE it
  // can touch the venue.
  let store: Store;
  try {
    // Admission is bound to this exact build: the release version plus, for an
    // installed tree, the commit the installer laid down (ticket 19).
    const release = readLocalVersion(repoRoot);
    const commit = readInstallInfo(repoRoot)?.commit;
    store = new Store(path.join(dataDir, 'deals.sqlite'), { programVersion: release && commit ? `${release}@${commit}` : release });
  } catch (err) {
    if (err instanceof LedgerRefusal) {
      // Refused before any write (ledger/version.ts): the ledger is exactly as
      // it was, for the program that can run on it.
      console.error(`Cannot start arb-tools: ${err.message}`);
      process.exit(1);
    }
    if (!isSqliteLockError(err)) throw err;
    console.error(
      `Cannot start arb-tools: the trading database is locked. Another server instance may already be running.\n` +
        `Check http://localhost:${port}; if it is not available, look for another process using this data directory before retrying.`,
    );
    process.exit(1);
  }

  // One-time migration guard: a retired basket engine journaled to baskets.jsonl.
  // If that journal's last word on any basket was non-terminal, the process died
  // mid-execution before the upgrade — the venue may hold orders/exposure the
  // engine knows nothing about. Surface it loudly; never guess.
  try {
    const legacyJournal = path.join(dataDir, 'baskets.jsonl');
    if (fs.existsSync(legacyJournal)) {
      const status = new Map<string, string>();
      for (const line of fs.readFileSync(legacyJournal, 'utf8').split('\n')) {
        try {
          const ev = JSON.parse(line) as { basketId?: string; type?: string; payload?: { status?: string } };
          if (!ev.basketId) continue;
          if (ev.type === 'planned') status.set(ev.basketId, 'executing');
          if (ev.type === 'basket-status' && ev.payload?.status) status.set(ev.basketId, ev.payload.status);
        } catch {
          /* torn line */
        }
      }
      const inflight = [...status.entries()].filter(([, s]) => s === 'executing').map(([id]) => id);
      if (inflight.length) {
        const msg = `Some old orders were open during the upgrade: ${inflight.join(', ')}. Check open orders and positions on Gate by hand.`;
        console.error(`⚠️  ${msg}`);
        store.alert('error', null, msg, Date.now(), { once: true });
      }
    }
  } catch {
    /* best-effort */
  }

  // Read once at boot; no env, HTTP or runtime override.
  const { config: engineConfig, warnings: engineConfigWarnings } = readEngineConfig(envPath);
  // Warnings from an earlier boot persist in alert_log; drop the ones this boot no longer raises.
  store.ackClearedAlerts(path.join(path.dirname(envPath), 'engine-config.json'), engineConfigWarnings);
  for (const msg of engineConfigWarnings) {
    console.error(`⚠️  ${msg}`);
    store.alert('warn', null, msg, Date.now(), { once: true });
  }
  engineTransport.configure(signedPoolOptions(engineConfig));

  loopDeps = {
    observation: process.env.ENGINE_OBSERVATION === '1'
      ? new EngineObservation(path.join(dataDir, 'engine-observation'), message =>
        store.alert('warn', null, message, Date.now()))
      : undefined,
    store,
    hedgeNotionalLowerBound: engineConfig.hedgeNotionalLowerBound,
    skipUnrelatedMakerWait: engineConfig.skipUnrelatedMakerWait,
    backgroundEntryQuote: engineConfig.backgroundEntryQuote,
    makerFastPoll: engineConfig.makerFastPoll,
    makerFastPollMs: engineConfig.makerFastPollMs,
    venue: gateVenue(getClients, fn => engineTransport.use(fn)),
    clock: { now: () => Date.now() },
    onFinish: () => {
      telegramSync.requestSync('deal');
      sharing.nudge();
      keepAwake.current?.update();
    },
    onSleep: (gap) => {
      const job = rebalanceJobs.read();
      if (job) sleepHaltSliced(slicedBootDeps(store), job, gap);
      for (const twap of twapJobs.live()) sleepHaltTwap(twapBootDeps(store), twap, gap);
    },
  };
  engine = { store, venue: loopDeps.venue, clock: loopDeps.clock };

  // A TWAP an older build saved as the rebalance job moves to twaps.json
  // first; then every TWAP that was running stops its slice and halts.
  migrateTwapOut(rebalanceJobs, twapJobs);
  for (const twap of twapJobs.live()) void bootHaltTwap(twapBootDeps(store), twap);
  keepAwake.current = startKeepAwake({
    platform: process.platform,
    pid: process.pid,
    spawn,
    isLive: () => needsAwake(store.listPairs({ activeOnly: true }), runStatuses({ rebalance: { jobs: rebalanceJobs }, twaps: { jobs: twapJobs } })),
  });
  const keepAwakeTimer = setInterval(() => keepAwake.current?.update(), 5000);
  keepAwakeTimer.unref();
  process.once('exit', () => keepAwake.current?.stop());
}

// Boros order placement. Absent config is the normal state (the panel still
// prices pairs and answers 503 on execute); malformed config is surfaced loudly
// at boot rather than at the moment someone tries to trade. The markets list is
// read through the same TTL cache the routes use, so resolving a market's
// collateral token costs nothing extra.
const cache = new TtlCache();
// Mutable so the browser's connect-wallet flow can provision an agent without a
// restart — same shape as the Gate credential hot-swap above.
const borosOrdersRef: { current: BorosOrderClient | undefined } = { current: undefined };
try {
  const agentConfig = readBorosAgentConfig();
  if (agentConfig) {
    borosOrdersRef.current = makeBorosApiOrderClient({
      ...agentConfig,
      // Shares the routes' cache key, so packing a MarketAcc costs no extra
      // upstream traffic and can never disagree with what the panel priced.
      tokenIdForMarket: async (marketId) => {
        const { value } = await cache.get('boros:markets', TTL.boros, () =>
          fetchBorosMarkets(resolveBorosFetch()),
        );
        return value.find((m) => m.marketId === marketId)?.tokenId;
      },
      // Same cached read, so an order that has to top its own gas up costs no
      // extra upstream traffic. The top-up is paid in the traded market's own
      // collateral, so its dollars are converted at that token's price.
      collateralPriceUsd: async (tokenId) => {
        const { value } = await cache.get('boros:markets', TTL.boros, () =>
          fetchBorosMarkets(resolveBorosFetch()),
        );
        return resolveCollateralPricesUsd(value).get(tokenId) ?? null;
      },
    });
    console.log(
      `Boros order placement enabled for ${agentConfig.root} (account ${agentConfig.accountId}) via a delegated agent key — this key can trade, but cannot deposit or withdraw.`,
    );
  }
} catch (err) {
  console.error(`⚠️  ${(err as Error).message}`);
}

const telegramVersion = readLocalVersion(repoRoot) ?? 'unknown';
const telegramBot = createBotClient({
  baseUrl: botBaseUrl(process.env),
  fetchImpl: resolveBorosFetch(),
  wallet: configuredRoot,
});
const telegramStatus = new TelegramStatus();
let pairPricer: ReturnType<typeof createPairPricer> | null = null;
const loadRebate = async () => {
  const client = currentRebateClient(appDeps);
  if (!client) return null;
  try {
    const { value } = await cache.get(
      `boros:rebate:${process.env.BOROS_ROOT_ADDRESS?.toLowerCase() ?? ''}`,
      TTL.boros,
      async () => (await client.status()).rebate,
    );
    return value;
  } catch {
    return null;
  }
};
const telegramSync = createTelegramSync({
  dataDir,
  bot: telegramBot,
  status: telegramStatus,
  readCoins: () => readTriggerCoins({
    cache,
    getClients,
    withReadClient: (fn) => signedTransports.readOnly.use(fn),
  }),
  probeRolls: createRollProbe({
    borosAddress: configuredRoot,
    buildAssetView: (params) => assetViewBuilderFor(appDeps)(params),
    loadMarkets: (fresh) => (pairPricer ??= createPairPricer(appDeps)).loadMarkets(fresh),
    price: (body, fresh) => (pairPricer ??= createPairPricer(appDeps)).priceRequest(body, fresh),
    loadRebate,
    now: Date.now,
  }),
  port,
  version: telegramVersion,
  now: Date.now,
  wallet: configuredRoot,
});
const telegramLink = createTelegramLink({
  dataDir,
  bot: telegramBot,
  pageUrl: `${botBaseUrl(process.env)}/alerts`,
  version: telegramVersion,
  now: Date.now,
  status: telegramStatus,
  onConfirmed: () => {
    telegramStatus.setAuth('ok');
    telegramSync.requestSync('linked');
  },
  onRestored: () => telegramSync.requestSync('restored'),
});

const transferJobs = new TransferFile(dataDir);
let readSnapshot: SnapshotReader | null = null;
let reconciler: Reconciler | null = null;
const sharing = createSharingService({
  dataDir,
  status: telegramStatus,
  readSnapshot: (wallet, viewTimeoutMs) => (readSnapshot ??= snapshotReaderFor(appDeps, loadRebate))(wallet, viewTimeoutMs),
  records: { store: engine?.store, rebalance: rebalanceJobs, transfer: transferJobs, twaps: twapJobs },
  fetchImpl: resolveBorosFetch(),
  appVersion: readLocalVersion(repoRoot),
  onOutcome: (event) => reconciler?.outcome(event),
  // Boros must still accept the agent key: a stored key it never approved, or
  // one that expired, is not a login. "Unknown" (Boros unreachable) keeps it.
  checkLogin: async (login) => {
    const approval = await readAgentApproval(resolveBorosFetch(), { root: login.root, accountId: 0, agentPrivateKey: login.agentPrivateKey });
    return approval.state !== 'not-approved' && approval.state !== 'expired';
  },
});
reconciler = createReconciler({
  now: Date.now,
  context: () => {
    const ctx = sharing.context();
    return ctx ? { key: ctx.loginKey, root: ctx.login.root } : null;
  },
  watch: (ctrl) => void sharing.watch(ctrl),
  record: (event) => sharing.record(event),
  schedule: (run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
  ...reconcileSources({
    cache,
    borosFetch: resolveBorosFetch(),
    getClients,
    store: engine?.store,
    rebalance: rebalanceJobs,
    twaps: twapJobs,
  }),
});
// The queue is saved about once a second; this saves the last second too on
// a normal exit. A kill by signal loses it, like a crash.
process.once('exit', () => sharing.stop());

const webDist = path.join(repoRoot, 'web', 'dist');

// Funding opportunities: background history and market reads into memory. The
// history is also saved to its own rebuildable cache file beside the ledger (not
// part of the ledger's version, migrations or backups), so a restart shows it at once.
const fundingHistoryStore = openFundingHistoryStore(path.join(dataDir, 'funding-history.sqlite'));
const fundingPublicRead = createOfficialPublicReader({
  crossExRulesDirect: process.env.FUNDING_CROSSEX_RULES_DIRECT === '1',
});
const fundingCatalog = createOfficialFundingCatalog({
  rules: async () => {
    try {
      const signal = AbortSignal.timeout(CROSSEX_FUNDING_RULES_TIMEOUT_MS);
      return parseRuleSymbols(await fundingPublicRead('GATE', CROSSEX_FUNDING_RULES_URL, signal));
    } catch (err) {
      console.warn(`Funding Spreads CrossEx rule read failed (${safeHistoryErrorDetail(err)})`);
      throw err;
    }
  },
  read: fundingPublicRead,
  disabledVenues: DISABLED_VENUES,
  assets: FUNDING_ASSETS,
});
const fundingServices = createFundingServices({
  contracts: fundingCatalog.contracts,
  sources: createOfficialHistorySources({
    read: fundingPublicRead,
    context: (venue, contractId) => fundingCatalog.historyContext(venue, contractId),
  }),
  persistence: fundingHistoryStore,
  disabledVenues: DISABLED_VENUES,
});
const bookSampling = openBookSampling(path.join(dataDir, 'book-samples.sqlite'), (m) => console.warn(m), DISABLED_VENUES);

const appDeps = {
  getClients,
  withReadClient: <T>(fn: (client: import('gate-api').CrossExApi) => Promise<T>) => signedTransports.readOnly.use(fn),
  // The same cache the Boros agent wiring above reads markets through, so a
  // MarketAcc pack and a priced panel can never disagree.
  cache,
  dataDir,
  // Daily PnL attribution collects through the shared period collector,
  // reading the slice timeline from the engine store — never loopback HTTP.
  attribution: { collect: createAttributionCollector({ getClients, dataDir, engine }), dataDir },
  // Created on first boot beside the .env.
  authToken: readOrCreateApiToken(path.dirname(envPath)),
  engine,
  opportunities: fundingServices.opportunities,
  funding: { ...fundingServices.funding, bookSamples: bookSampling?.store,
    reads: signedTransports.fundingReads.reads },
  // UPDATE_CHECK=0 lets an install opt out of the GitHub read entirely.
  install: readInstallInfo(repoRoot),
  updateCheck: { current: readLocalVersion(repoRoot), disabled: process.env.UPDATE_CHECK === '0' },
  rebalance: {
    jobs: rebalanceJobs,
    interest: new InterestFile(dataDir),
    onDone: () => {
      telegramSync.requestSync('rebalance');
      sharing.nudge();
    },
  },
  twaps: {
    jobs: twapJobs,
    watch: twapWatch,
    onDone: () => {
      telegramSync.requestSync('rebalance');
      sharing.nudge();
    },
  },
  transfer: {
    jobs: transferJobs,
    onDone: () => {
      telegramSync.requestSync('transfer');
      sharing.nudge();
    },
  },
  telegram: { link: telegramLink, sync: telegramSync, status: telegramStatus, bot: telegramBot, wallet: configuredRoot },
  sharing: { service: sharing },
  getBorosOrders: () => borosOrdersRef.current,
  borosAgent: {
    envPath,
    hardenConfigDir,
    setOrderClient: (client: BorosOrderClient | undefined) => {
      borosOrdersRef.current = client;
    },
    // A new login syncs Telegram alerts for this wallet now, not at the next
    // 5-minute sync.
    onApproved: () => {
      telegramSync.requestSync('login');
      sharing.loginChanged();
    },
    onLoginChanged: () => sharing.loginChanged(),
  },
  credentials: {
    envPath,
    hardenConfigDir,
    setClients: (clients: Clients) => {
      signedTransports.invalidate();
      clientsRef.current = clients;
    },
  },
};
// Routes and the sole writer consult the same fresh, read-only evidence port.
const readClaimEvidence = claimReader(getClients, () => engine?.clock.now() ?? Date.now());
if (loopDeps) loopDeps.readClaimEvidence = readClaimEvidence;
const app = buildApp({ ...appDeps, readClaimEvidence });
app.addHook('onClose', async () => {
  fundingServices.stop();
  fundingHistoryStore.close();
  bookSampling?.stop();
  await signedTransports.close();
  await loopDeps?.observation?.close();
});

// Serve the built SPA when present (`yarn start`); in dev, Vite proxies /api here.
if (fs.existsSync(path.join(webDist, 'index.html'))) {
  // The HTML is served BY US so the token can be injected; the hashed assets
  // still go through the static plugin. no-store (and no ETag) because a
  // cached copy could otherwise revive a page carrying a stale token.
  // @fastify/static registers only a wildcard, so these explicit routes win.
  if (appDeps.authToken) {
    const token = appDeps.authToken;
    const serveIndex = async (_req: unknown, reply: { header: (k: string, v: string) => typeof reply; type: (t: string) => typeof reply; send: (b: string) => unknown }) =>
      reply
        .header('cache-control', 'no-store')
        .type('text/html; charset=utf-8')
        .send(tokenizedIndexHtml(webDist, token));
    app.get('/', serveIndex);
    app.get('/index.html', serveIndex);
  }
  app.register(fastifyStatic, { root: webDist });
}

app
  .listen({ host, port })
  .then(() => {
    // The reconcile loop IS recovery: any deal that was mid-flight when the
    // server died just gets its next tick. Started after listen so a port
    // conflict (second instance) can never run venue mutations first.
    if (loopDeps && engine) engine.wake = startLoop(loopDeps).wake;
    fundingServices.start();
    // Off the request path, so the first LIGHTER book a preview reads is not UNKNOWN; started
    // before the sampler, whose first LIGHTER read then waits for it instead of racing it.
    void warmLighterMarkets().catch((err) => console.warn(`LIGHTER market warm-up failed: ${(err as Error).message}`));
    bookSampling?.start();
    void telegramLink.settled().then(() => telegramSync.start());
    sharing.start();
    const shown = host === '127.0.0.1' ? 'localhost' : host;
    console.log(`arb-tools server listening on http://${shown}:${port}`);
  })
  .catch((err) => {
    if (errorCode(err) === 'EADDRINUSE') {
      console.error(
        `Cannot start arb-tools: port ${port} is already in use.\n` +
          `Another server instance may be available at http://localhost:${port}; use it or stop it before starting another.`,
      );
      process.exit(1);
    }
    console.error(err);
    process.exit(1);
  });
