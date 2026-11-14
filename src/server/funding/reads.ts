/**
 * The read-only venue surface a funding preview and its acceptance consult
 * (ticket 12). Every method is one fresh read — no cache, no write — and
 * throws on failure; the caller turns a throw into UNKNOWN, never a pass.
 */
import type https from 'node:https';
import type { CrossExApi, CrossexAccount, CrossexOrder, Symbol as RuleSymbol } from 'gate-api';
import { gateProxy, type Clients } from '../../core/clients';
import { engineProxyRoute, keepAliveCrossEx } from '../../core/engine-transport';
import { fetchVenueBookWithDiagnostics, type VenueBookResult } from '../../core/estimate/books';
import type { VenueFeeRow } from '../../core/estimate/fees';
import { getPositionLimits } from '../../core/orders';

export interface FundingReads {
  rules(symbols: string[]): Promise<RuleSymbol[]>;
  /** Highest settable leverage per symbol. */
  leverageMax(symbols: string[]): Promise<Map<string, number>>;
  /** Current leverage per symbol — a signed read. */
  leverage(symbols: string[]): Promise<Record<string, unknown>>;
  fees(): Promise<VenueFeeRow[]>;
  book(exchange: string, base: string, quote: string): Promise<VenueBookResult>;
  account(): Promise<CrossexAccount>;
  positions(): Promise<unknown>;
  openOrders(): Promise<unknown>;
  /** Most recent order history, newest first. */
  historyOrders(): Promise<CrossexOrder[]>;
}

/** Up to 7 signed reads per preview run at once; a pool of its own, apart from the engine's. */
const READ_SOCKETS = 8;
const pools = new WeakMap<Clients, { route: string | undefined; agent: https.Agent; client: CrossExApi }>();

/**
 * Previews re-read every 10 s, and the shared client's Axios proxy closes every tunnel, so each
 * signed read paid a fresh CONNECT+TLS (~1 s via GATE_PROXY). These reads keep theirs alive, per
 * credential set and proxy route. A client the pool cannot serve (no TLS endpoint, no factory)
 * reads through the shared client, as before; reads only, so nothing here retries or writes.
 */
function pooledCrossEx(clients: Clients): CrossExApi {
  const route = engineProxyRoute(gateProxy());
  const hit = pools.get(clients);
  if (hit && hit.route === route) return hit.client;
  hit?.agent.destroy();
  pools.delete(clients);
  try {
    const { agent, client } = keepAliveCrossEx(clients, route, READ_SOCKETS);
    pools.set(clients, { route, agent, client });
    return client;
  } catch {
    return clients.crossEx;
  }
}

export function gateFundingReads(getClients: () => Clients): FundingReads {
  const crossEx = () => pooledCrossEx(getClients());
  return {
    rules: async (symbols) => (await crossEx().listCrossexRuleSymbols({ symbols: symbols.join(',') })).body ?? [],
    // The top tier's leverage; a symbol with no tiers is left out.
    leverageMax: async (symbols) => {
      const out = new Map<string, number>();
      for (const [symbol, limit] of await getPositionLimits(crossEx(), symbols)) if (limit) out.set(symbol, limit.leverage);
      return out;
    },
    leverage: async (symbols) => (await crossEx().getCrossexPositionsLeverage({ symbols: symbols.join(',') })).body ?? {},
    fees: async () => (await crossEx().getCrossexFee()).body as VenueFeeRow[],
    book: fetchVenueBookWithDiagnostics,
    account: async () => (await crossEx().getCrossexAccount()).body,
    positions: async () => (await crossEx().listCrossexPositions()).body,
    openOrders: async () => (await crossEx().listCrossexOpenOrders({})).body,
    // shortcut: only the latest 1000 orders, raise the page cap if older fills matter.
    historyOrders: async () => {
      const out: CrossexOrder[] = [];
      for (let page = 1; page <= 10; page++) {
        const rows = (await crossEx().listCrossexHistoryOrders({ page, limit: 100 })).body ?? [];
        out.push(...rows);
        if (rows.length < 100) break;
      }
      return out;
    },
  };
}
