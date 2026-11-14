/** The Gate read port behind funding previews (ticket 12): reads only. */
import { describe, expect, it } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { gateFundingReads } from '../../src/server/funding/reads';

describe('gateFundingReads', () => {
  it('reads rules and leverage for the exact symbols', async () => {
    const asked: unknown[] = [];
    const clients = {
      crossEx: {
        listCrossexRuleSymbols: async (opts: unknown) => { asked.push(opts); return { body: [{ symbol: 'A' }] }; },
        getCrossexPositionsLeverage: async (opts: unknown) => { asked.push(opts); return { body: { A: '5' } }; },
      },
    } as unknown as Clients;
    const reads = gateFundingReads(() => clients);
    expect(await reads.rules(['A', 'B'])).toEqual([{ symbol: 'A' }]);
    expect(await reads.leverage(['A', 'B'])).toEqual({ A: '5' });
    expect(asked).toEqual([{ symbols: 'A,B' }, { symbols: 'A,B' }]);
  });

  it('pages order history until a short page, at most 10 pages', async () => {
    const pages: number[] = [];
    const rowsOf = (n: number) => Array.from({ length: n }, () => ({ symbol: 'X' }));
    const history = (full: number) => gateFundingReads(() => ({
      crossEx: { listCrossexHistoryOrders: async ({ page }: { page: number }) => { pages.push(page); return { body: rowsOf(page <= full ? 100 : 3) }; } },
    }) as unknown as Clients).historyOrders();
    expect(await history(2)).toHaveLength(203);
    expect(pages).toEqual([1, 2, 3]);
    pages.length = 0;
    expect(await history(99)).toHaveLength(1000);
    expect(pages).toHaveLength(10);
  });

  it('leases the signed client through the given transport for every read, history as one lease', async () => {
    const leases: string[] = [];
    const pooled = {
      getCrossexAccount: async () => ({ body: 'acct' }),
      listCrossexHistoryOrders: async ({ page }: { page: number }) => ({ body: page === 1 ? Array(100).fill({}) : [{}] }),
    };
    const shared = { getCrossexAccount: async () => ({ body: 'shared' }) };
    const reads = gateFundingReads(() => ({ crossEx: shared }) as unknown as Clients,
      async (fn) => { leases.push('lease'); return fn(pooled as never); });
    expect(await reads.account()).toBe('acct');
    expect(await reads.historyOrders()).toHaveLength(101);
    expect(leases).toHaveLength(2);
  });
});
