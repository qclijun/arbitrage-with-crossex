import { createHash } from 'node:crypto';
import nock from 'nock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FUNDING_FEEDS } from '../../src/core/funding/feeds';
import { legKey } from '../../src/core/funding/history-cache';
import { createFundingMarket } from '../../src/core/funding/market';
import { createOfficialFundingCatalog } from '../../src/core/funding/official-catalog';

beforeEach(() => nock.disableNetConnect());
afterEach(() => { nock.cleanAll(); nock.enableNetConnect(); });

const url = '/api/v4/futures/usdt/contracts';
const rule = (base: string) => ({
  symbol: `GATE_FUTURE_${base}_USDT`, exchangeType: 'GATE', businessType: 'FUTURE', state: 'live', delistTime: '0',
});
const gate = (name: string, extra: Record<string, unknown> = {}) => ({
  name, type: 'direct', create_time: 1_574_035_200, status: 'trading', in_delisting: false,
  funding_rate: '0.000072', funding_interval: 28_800, funding_next_apply: 1_574_400_000,
  mark_price: '65000.1', ...extra,
});

function marketFor(rules: ReturnType<typeof rule>[], now: () => number = () => 1_000_000) {
  const catalog = createOfficialFundingCatalog({ rules: async () => rules, now });
  const market = createFundingMarket({ contracts: catalog.contracts, feeds: { GATE: FUNDING_FEEDS.GATE }, now });
  return { catalog, market };
}

describe('Gate contracts round reuse', () => {
  it('transfers contracts once and parses listing evidence and current funding from the same response', async () => {
    const payload = [
      gate('BTC_USDT', { create_time: 'invalid', funding_rate: '0.0001', funding_interval: 14_400,
        funding_next_apply: 1_574_400_000 }),
      gate('OLD_USDT', { in_delisting: true }),
      gate('CLOSED_USDT', { status: 'closed', funding_rate: '-0.0002' }),
      gate('BROKEN_USDT', { funding_rate: 'invalid' }),
    ];
    const scope = nock('https://api.gateio.ws').get(url).once().reply(200, payload);
    const { catalog, market } = marketFor([rule('BTC'), rule('OLD'), rule('CLOSED')]);

    await market.runOnce();

    expect(scope.isDone()).toBe(true);
    const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const view = market.view();
    expect(view.contracts).toMatchObject({ state: 'ready', listings: [
      { venue: 'GATE', contractId: 'BTC_USDT', underlying: { id: 'BTC', evidence: expect.stringContaining(hash) } },
    ] });
    expect(view.current.get(legKey({ venue: 'GATE', contractId: 'BTC_USDT' }))).toEqual({
      rate: '0.0001', intervalHours: 4, nextAt: 1_574_400_000_000, at: 1_000_000,
    });
    expect(view.current.get(legKey({ venue: 'GATE', contractId: 'CLOSED_USDT' }))).toMatchObject({ rate: '-0.0002' });
    expect(view.current.has(legKey({ venue: 'GATE', contractId: 'OLD_USDT' }))).toBe(false);
    expect(view.current.has(legKey({ venue: 'GATE', contractId: 'BROKEN_USDT' }))).toBe(false);
    expect(view.feeds).toEqual([{ venue: 'GATE', ok: true, at: 1_000_000, count: 2, error: null }]);
    expect(catalog.historyContext('GATE', 'BTC_USDT')).toEqual({ listing: null, rules: [] });
    expect(catalog.historyContext('GATE', 'OLD_USDT')).toBeNull();
    expect(catalog.historyContext('GATE', 'CLOSED_USDT')).toBeNull();
  });

  it('refreshes current Gate funding within the catalog TTL without reusing its old contracts response', async () => {
    let now = 1_000_000;
    const first = [gate('BTC_USDT', { funding_rate: '0.0001' })];
    const second = [gate('BTC_USDT', { funding_rate: '0.0002', funding_interval: 3_600 })];
    nock('https://api.gateio.ws').get(url).once().reply(200, first);
    const { market } = marketFor([rule('BTC')], () => now);
    await market.runOnce();
    const initial = market.view().contracts;
    const evidence = initial.state === 'ready' ? initial.listings[0]!.underlying!.evidence : '';

    now += 60_000;
    const current = nock('https://api.gateio.ws').get(url).once().reply(200, second);
    await market.runOnce();

    expect(current.isDone()).toBe(true);
    const view = market.view();
    expect(view.contracts).toMatchObject({ state: 'ready', at: 1_000_000, lastAttempt: { at: 1_060_000, ok: true } });
    expect(view.contracts.state === 'ready' && view.contracts.listings[0]!.underlying!.evidence).toBe(evidence);
    expect(evidence).toContain(createHash('sha256').update(JSON.stringify(first)).digest('hex'));
    expect(evidence).not.toContain(createHash('sha256').update(JSON.stringify(second)).digest('hex'));
    expect(view.current.get(legKey({ venue: 'GATE', contractId: 'BTC_USDT' }))).toMatchObject({
      rate: '0.0002', intervalHours: 1, at: 1_060_000,
    });
  });

  it('keeps a valid catalog but reports empty when every funding row is invalid', async () => {
    const payload = [gate('BTC_USDT', { funding_rate: 'invalid' })];
    const scope = nock('https://api.gateio.ws').get(url).once().reply(200, payload);
    const { catalog, market } = marketFor([rule('BTC')]);

    await market.runOnce();

    expect(scope.isDone()).toBe(true);
    expect(market.view().contracts).toMatchObject({ state: 'ready', listings: [{ contractId: 'BTC_USDT' }] });
    expect(market.view().feeds).toEqual([{ venue: 'GATE', ok: false, at: null, count: 0, error: 'empty',
      lastFailure: { at: 1_000_000, category: 'empty', reason: 'no valid funding quotes returned' } }]);
    expect(market.view().current.size).toBe(0);
    expect(catalog.historyContext('GATE', 'BTC_USDT')).toMatchObject({ listing: { at: 1_574_035_200_000 } });
  });

  it('retries funding independently after the shared catalog read fails without re-stamping catalog evidence', async () => {
    let now = 1_000_000;
    const first = [gate('BTC_USDT')];
    const second = [gate('BTC_USDT', { create_time: 1_600_000_000, funding_rate: '0.0002', funding_interval: 14_400 })];
    nock('https://api.gateio.ws').get(url).once().reply(200, first);
    const { catalog, market } = marketFor([rule('BTC')], () => now);
    await market.runOnce();
    const initialContracts = market.view().contracts;
    const firstEvidence = initialContracts.state === 'ready' ? initialContracts.listings[0]!.underlying!.evidence : '';

    now += 300_000;
    const failedCatalog = nock('https://api.gateio.ws').get(url).once().reply(503, { message: 'down' });
    const retry = nock('https://api.gateio.ws').get(url).once().reply(200, second);
    await market.runOnce();

    expect(failedCatalog.isDone()).toBe(true);
    expect(retry.isDone()).toBe(true);
    const view = market.view();
    expect(view.contracts).toMatchObject({ state: 'ready', failures: { GATE: { at: 1_300_000 } } });
    expect(view.contracts.state === 'ready' && view.contracts.listings[0]!.underlying!.evidence).toBe(firstEvidence);
    expect(firstEvidence).toContain(createHash('sha256').update(JSON.stringify(first)).digest('hex'));
    expect(firstEvidence).not.toContain(createHash('sha256').update(JSON.stringify(second)).digest('hex'));
    expect(catalog.historyContext('GATE', 'BTC_USDT')).toMatchObject({ listing: { at: 1_574_035_200_000 } });
    expect(view.current.get(legKey({ venue: 'GATE', contractId: 'BTC_USDT' }))).toMatchObject({
      rate: '0.0002', intervalHours: 4, at: 1_300_000,
    });
    expect(view.feeds).toEqual([{ venue: 'GATE', ok: true, at: 1_300_000, count: 1, error: null }]);
  });

  it('does not reuse an incomplete successful HTTP response for the funding retry', async () => {
    let now = 1_000_000;
    nock('https://api.gateio.ws').get(url).once().reply(200, [gate('BTC_USDT')]);
    const { market } = marketFor([rule('BTC')], () => now);
    await market.runOnce();

    now += 300_000;
    const incomplete = nock('https://api.gateio.ws').get(url).once().reply(200, []);
    const retry = nock('https://api.gateio.ws').get(url).once().reply(200, [
      gate('BTC_USDT', { funding_rate: '0.0004', funding_interval: 3_600 }),
    ]);
    await market.runOnce();

    expect(incomplete.isDone()).toBe(true);
    expect(retry.isDone()).toBe(true);
    expect(market.view().feeds[0]).toMatchObject({ ok: true, at: 1_300_000, count: 1 });
    expect(market.view().current.get(legKey({ venue: 'GATE', contractId: 'BTC_USDT' }))).toMatchObject({
      rate: '0.0004', intervalHours: 1, at: 1_300_000,
    });
  });

  it('keeps both last-good timestamps after a double failure and refreshes evidence and history on recovery', async () => {
    let now = 1_000_000;
    const first = [gate('BTC_USDT')];
    const recovered = [gate('BTC_USDT', { create_time: 1_600_000_000, funding_rate: '-0.0003', funding_interval: 3_600,
      funding_next_apply: 1_600_003_600 })];
    nock('https://api.gateio.ws').get(url).once().reply(200, first);
    const { catalog, market } = marketFor([rule('BTC')], () => now);
    await market.runOnce();

    now += 300_000;
    nock('https://api.gateio.ws').get(url).twice().reply(503, { message: 'down' });
    await market.runOnce();
    let view = market.view();
    expect(view.current.get(legKey({ venue: 'GATE', contractId: 'BTC_USDT' }))).toMatchObject({
      rate: '0.000072', intervalHours: 8, at: 1_000_000,
    });
    expect(view.feeds[0]).toMatchObject({ ok: false, at: 1_000_000, count: 1,
      lastFailure: { at: 1_300_000, httpStatus: 503 } });
    expect(catalog.historyContext('GATE', 'BTC_USDT')).toMatchObject({ listing: { at: 1_574_035_200_000 } });

    now += 300_000;
    const recovery = nock('https://api.gateio.ws').get(url).once().reply(200, recovered);
    await market.runOnce();
    expect(recovery.isDone()).toBe(true);
    view = market.view();
    const hash = createHash('sha256').update(JSON.stringify(recovered)).digest('hex');
    expect(view.contracts).toMatchObject({ state: 'ready', at: 1_600_000, listings: [
      { underlying: { evidence: expect.stringContaining(hash) } },
    ] });
    expect(view.current.get(legKey({ venue: 'GATE', contractId: 'BTC_USDT' }))).toEqual({
      rate: '-0.0003', intervalHours: 1, nextAt: 1_600_003_600_000, at: 1_600_000,
    });
    expect(view.feeds[0]).toMatchObject({ ok: true, at: 1_600_000, count: 1, error: null,
      lastFailure: { at: 1_300_000, httpStatus: 503 } });
    expect(catalog.historyContext('GATE', 'BTC_USDT')).toMatchObject({ listing: { at: 1_600_000_000_000 } });
  });
});
