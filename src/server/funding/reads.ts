/**
 * The read-only venue surface a funding preview and its acceptance consult
 * (ticket 12). Every method is one fresh read — no cache, no write — and
 * throws on failure; the caller turns a throw into UNKNOWN, never a pass.
 */
import type { CrossExApi, CrossexAccount, CrossexOrder, Symbol as RuleSymbol } from 'gate-api';
import type { Clients } from '../../core/clients';
import { fetchVenueBookWithDiagnostics, type VenueBookResult } from '../../core/estimate/books';
import type { VenueFeeRow } from '../../core/estimate/fees';
import { getPositionLimits } from '../../core/orders';

export interface FundingRateLike {
  coin: string;
  exchangeType: string;
  hourInterestRate: string;
}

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
  /** Hourly borrow rates per venue/coin. Optional on test doubles. */
  interestRates?: () => Promise<FundingRateLike[]>;
}

/**
 * `read` leases the signed client per read: the server passes its funding-read
 * EngineTransport (a keep-alive pool of its own, see docs/ENGINE-SIGNED-POOL.md); without
 * one, reads use the shared client.
 */
export function gateFundingReads(getClients: () => Clients,
  // Same shape as engine-transport's WithEngineClient; not imported, since the web build type-checks this file.
  read: <T>(fn: (client: CrossExApi) => Promise<T>) => Promise<T> = (fn) => fn(getClients().crossEx)): FundingReads {
  return {
    rules: async (symbols) => (await read((c) => c.listCrossexRuleSymbols({ symbols: symbols.join(',') }))).body ?? [],
    // The top tier's leverage; a symbol with no tiers is left out.
    leverageMax: async (symbols) => {
      const out = new Map<string, number>();
      for (const [symbol, limit] of await read((c) => getPositionLimits(c, symbols))) if (limit) out.set(symbol, limit.leverage);
      return out;
    },
    leverage: async (symbols) => (await read((c) => c.getCrossexPositionsLeverage({ symbols: symbols.join(',') }))).body ?? {},
    fees: async () => (await read((c) => c.getCrossexFee())).body as VenueFeeRow[],
    book: fetchVenueBookWithDiagnostics,
    account: async () => (await read((c) => c.getCrossexAccount())).body,
    positions: async () => (await read((c) => c.listCrossexPositions())).body,
    openOrders: async () => (await read((c) => c.listCrossexOpenOrders({}))).body,
    // shortcut: only the latest 1000 orders, raise the page cap if older fills matter.
    historyOrders: () => read(async (c) => {
      const out: CrossexOrder[] = [];
      for (let page = 1; page <= 10; page++) {
        const rows = (await c.listCrossexHistoryOrders({ page, limit: 100 })).body ?? [];
        out.push(...rows);
        if (rows.length < 100) break;
      }
      return out;
    }),
    interestRates: async () => (await read((c) => c.getCrossexInterestRate())).body ?? [],
  };
}
