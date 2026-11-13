import { describe, expect, it } from 'vitest';
import { entrySpreadMedian, WINDOW_MINUTES, type BookSample } from '../../src/server/funding/book-samples/median';
import { estimateFundingScenario, type Level } from '../../src/core/funding/scenario';
import { entrySpreadBp } from '../../src/engine/entry-spread';
import { book as costBook, leg, scenario } from '../helpers/funding-cost-fixture';

const NOW = 30_000_000;
const minutes = (n: number, from = NOW - n + 1) => Array.from({ length: n }, (_, i) => from + i);
const book = (minute: number, bids: Level[], asks: Level[]): BookSample => ({ minute, bids, asks });

describe('entrySpreadMedian', () => {
  it('prices a short maker at its ask against a hedge buy walked through depth', () => {
    const all = minutes(WINDOW_MINUTES);
    const maker = all.map((m) => book(m, [['100.4', '9']], [['100.5', '9']]));
    // 2 coins across 99 and 101 average 100: (100.5 - 100) / 100 = 50 bp.
    const hedge = all.map((m) => book(m, [['98', '9']], [['99', '1'], ['101', '1']]));
    expect(entrySpreadMedian({ maker, hedge, makerSide: 'SELL', qty: '2', nowMinute: NOW, earliestMinute: all[0]! }))
      .toEqual({ status: 'known', medianBp: '50', coverage: 1 });
  });

  it('prices a long maker at its bid against a hedge sell into bids', () => {
    const all = minutes(WINDOW_MINUTES);
    const maker = all.map((m) => book(m, [['99.5', '9']], [['99.6', '9']]));
    const hedge = all.map((m) => book(m, [['100', '5']], [['100.1', '5']]));
    expect(entrySpreadMedian({ maker, hedge, makerSide: 'BUY', qty: '1', nowMinute: NOW, earliestMinute: all[0]! }))
      .toMatchObject({ status: 'known', medianBp: '50' });
  });

  it('takes the midpoint of the two middle minutes on an even count', () => {
    const all = minutes(WINDOW_MINUTES);
    // Half the week at 10 bp, half at 30 bp.
    const maker = all.map((m, i) => book(m, [['1', '9']], [[i % 2 ? '100.3' : '100.1', '9']]));
    const hedge = all.map((m) => book(m, [['99', '9']], [['100', '9']]));
    expect(entrySpreadMedian({ maker, hedge, makerSide: 'SELL', qty: '1', nowMinute: NOW, earliestMinute: all[0]! }))
      .toMatchObject({ status: 'known', medianBp: '20' });
  });

  it('counts only minutes both venues sampled with enough depth, and needs 70% of the week', () => {
    const all = minutes(WINDOW_MINUTES);
    const enough = Math.ceil(WINDOW_MINUTES * 0.7);
    const maker = all.map((m) => book(m, [['1', '9']], [['100.5', '9']]));
    const deep = (n: number) => all.map((m, i) => book(m, [['99', '9']], [['100', i < n ? '2' : '1']]));
    const input = { maker, makerSide: 'SELL' as const, qty: '2', nowMinute: NOW, earliestMinute: all[0]! };
    expect(entrySpreadMedian({ ...input, hedge: deep(enough) })).toMatchObject({ status: 'known' });
    expect(entrySpreadMedian({ ...input, hedge: deep(enough - 1) }))
      .toEqual({ status: 'none', reason: 'low-coverage', coverage: (enough - 1) / WINDOW_MINUTES });
    // A hedge minute with no maker minute beside it is no sample.
    expect(entrySpreadMedian({ ...input, maker: maker.slice(WINDOW_MINUTES - enough + 1), hedge: deep(WINDOW_MINUTES) }))
      .toMatchObject({ status: 'none', reason: 'low-coverage' });
  });

  it('skips a minute whose hedge book has a malformed level', () => {
    const all = minutes(WINDOW_MINUTES);
    const maker = all.map((m) => book(m, [['1', '9']], [['100.5', '9']]));
    const hedge = all.map((m, i) => book(m, [['99', '9']], [['100', i === 0 ? '-1' : '9']]));
    expect(entrySpreadMedian({ maker, hedge, makerSide: 'SELL', qty: '1', nowMinute: NOW, earliestMinute: all[0]! }))
      .toEqual({ status: 'known', medianBp: '50', coverage: (WINDOW_MINUTES - 1) / WINDOW_MINUTES });
  });

  it('ignores samples outside the window', () => {
    const all = minutes(WINDOW_MINUTES);
    const old = minutes(WINDOW_MINUTES, NOW - 2 * WINDOW_MINUTES + 1);
    const maker = [...old, ...all].map((m) => book(m, [['1', '9']], [['100.5', '9']]));
    const hedge = [...old.map((m) => book(m, [['99', '9']], [['90', '9']])), ...all.map((m) => book(m, [['99', '9']], [['100', '9']]))];
    expect(entrySpreadMedian({ maker, hedge, makerSide: 'SELL', qty: '1', nowMinute: NOW, earliestMinute: old[0]! }))
      .toEqual({ status: 'known', medianBp: '50', coverage: 1 });
  });

  it('has no median before a full week of history, whatever the coverage', () => {
    const all = minutes(WINDOW_MINUTES);
    const maker = all.map((m) => book(m, [['1', '9']], [['100.5', '9']]));
    const hedge = all.map((m) => book(m, [['99', '9']], [['100', '9']]));
    const input = { maker, hedge, makerSide: 'SELL' as const, qty: '1', nowMinute: NOW };
    expect(entrySpreadMedian({ ...input, earliestMinute: all[1]! })).toMatchObject({ status: 'none', reason: 'short-history' });
    expect(entrySpreadMedian({ ...input, earliestMinute: null })).toMatchObject({ status: 'none', reason: 'short-history' });
  });
});

describe('entrySpreadMedian prices like the funding preview', () => {
  const makerBook: Level[][] = [[['100.2', '1'], ['100.1', '5']], [['100.4', '1'], ['100.6', '5']]];
  const hedgeBook: Level[][] = [[['99.9', '0.5'], ['99.7', '1'], ['99.2', '9']], [['100.1', '0.5'], ['100.3', '1'], ['101.1', '9']]];
  for (const makerLeg of ['short', 'long'] as const) {
    it(`matches the preview's entry spread for a ${makerLeg} maker over a whole week of that book`, () => {
      const hedgeLeg = makerLeg === 'short' ? 'long' : 'short';
      const known = (rows: Level[][]) => ({ ...costBook('1'), bids: rows[0]!, asks: rows[1]! });
      const s = estimateFundingScenario(scenario({ quantity: '2', makerLeg,
        [makerLeg]: leg('OKX_FUTURE_ETH_USDT', '0', '100', { book: known(makerBook) }),
        [hedgeLeg]: leg('HYPERLIQUID_FUTURE_ETH_USDT', '0', '100', { book: known(hedgeBook) }) }));
      const price = (side: string) => s.normal.lines.find((l) => l.item === 'book' && l.phase === 'open' && l.leg === side)!.price;
      const side = makerLeg === 'short' ? 'SELL' : 'BUY';
      const preview = entrySpreadBp(side, price(makerLeg), price(hedgeLeg))!;
      const all = minutes(WINDOW_MINUTES);
      const result = entrySpreadMedian({ makerSide: side, qty: '2', nowMinute: NOW, earliestMinute: all[0]!,
        maker: all.map((m) => book(m, makerBook[0]!, makerBook[1]!)), hedge: all.map((m) => book(m, hedgeBook[0]!, hedgeBook[1]!)) });
      expect(preview).not.toBe('0');
      expect(result).toMatchObject({ status: 'known', medianBp: preview });
    });
  }
});

it('refuses a quantity it cannot price instead of calling it low coverage', () => {
  const input = { maker: [], hedge: [], makerSide: 'SELL' as const, nowMinute: NOW, earliestMinute: 0 };
  for (const qty of ['', 'abc', '0', '-1']) expect(() => entrySpreadMedian({ ...input, qty })).toThrow(/quantity/);
});
