import { describe, expect, it } from 'vitest';
import { ROW } from '../../test/fundingOrderForm';
import { DEFAULT_DRAFT, draftErrors, leverageFor, previewRequest, quantityFor } from './orderDraft';

describe('quantityFor', () => {
  it('floors the notional to four significant figures, snapping exact quotients', () => {
    expect(quantityFor(10_000, 64_000)).toBe('0.1562');
    expect(quantityFor(10_000, 10_000 / 0.57)).toBe('0.57');
    expect(quantityFor(10_000, 10_000 / 2.01)).toBe('2.01');
    expect(quantityFor(10_000, 4000)).toBe('2.5');
    expect(quantityFor(10_000, 0.001)).toBe('10000000');
  });

  it('caps at twelve decimals and refuses an unpriceable quantity', () => {
    expect(quantityFor(10_000, 1e15)).toBe('0.00000000001');
    expect(quantityFor(10_000, 1e17)).toBeNull();
    for (const bad of [undefined, 0, -1, NaN, Infinity]) expect(quantityFor(10_000, bad)).toBeNull();
  });
});

describe('leverageFor', () => {
  it('takes the whole max leverage the field accepts, else nothing', () => {
    expect(leverageFor(50.5)).toBe('50');
    expect(leverageFor(125)).toBe('125');
    expect(leverageFor(1)).toBe('1');
    for (const bad of [undefined, 0, 0.5, 1000, NaN]) expect(leverageFor(bad)).toBeNull();
  });
});

describe('draftErrors', () => {
  const market = { mid: 50_000, leverage: { short: '20', long: '10' } };
  it('previews the default draft once the price and both caps are read', () => {
    expect(draftErrors(DEFAULT_DRAFT, market)).toEqual({});
    expect(Object.keys(draftErrors(DEFAULT_DRAFT, { mid: undefined, leverage: { short: null, long: '10' } })).sort()).toEqual(['capitalUsd', 'leverage']);
  });

  it('sizes the capital at the short mid and levers each leg at its cap', () => {
    const req = previewRequest(ROW, 30, 'snap-1', { ...DEFAULT_DRAFT, capitalUsd: '6400' }, { ...market, mid: 64_000 });
    expect(req).toMatchObject({ quantity: '0.1', leverage: { short: '20', long: '10' } });
    expect(draftErrors({ ...DEFAULT_DRAFT, capitalUsd: '0.000000001' }, market).capitalUsd).toBe('too small to size at the short mid');
  });
});
