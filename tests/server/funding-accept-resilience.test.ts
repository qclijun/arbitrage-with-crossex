/**
 * Resilience of POST /api/funding/intents & /preview (timeout + cold cache isolation):
 * - A hung evidence read aborts at evidenceTimeoutMs (< EVIDENCE_TTL_MS), answering 409 without mutating state.
 * - 409 refusal previews never block on cold historyOrders(), while warm cached executionTimes are still reused.
 * - A hung historyOrders() during POST /api/funding/preview degrades executionTime to UNKNOWN within evidenceTimeoutMs.
 * - Slow or refused POST /api/funding/intents attempts emit one concise non-secret diagnostic warning.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { confirm, fundingWorld, LONG_SYMBOL, SHORT_SYMBOL, type FundingWorld } from '../helpers/funding-intent-fixture';

let w: FundingWorld;
afterEach(async () => {
  vi.restoreAllMocks();
  await w?.app.close();
});

const order = (symbol: string, ms: number) =>
  ({ symbol, type: 'MARKET', timeInForce: 'IOC', executedQty: '0.1', createTime: '1000', updateTime: String(1000 + ms) });

describe('funding acceptance resilience', () => {
  it('aborts a hanging evidence read at evidenceTimeoutMs and refuses with 409 instead of stalling', async () => {
    w = fundingWorld({ evidenceTimeoutMs: 50 });
    const preview = await w.preview();
    expect(preview.status).toBe(200);

    w.reads.positions = () => new Promise(() => {});
    const started = performance.now();
    const res = await w.accept(confirm(preview));
    const elapsed = performance.now() - started;

    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('admission-refused');
    expect(res.body.preview.blockers.map((b: { code: string }) => b.code)).toContain('positions-unknown');
    expect(elapsed).toBeLessThan(500);
    expect(w.store.listPairs()).toEqual([]);
    expect(w.store.slices.get('fs-intent-001')).toBeNull();
  });

  it('never blocks 409 refusals (preview-changed or preview-expired) on cold historyOrders()', async () => {
    w = fundingWorld({ evidenceTimeoutMs: 50 });
    let allowHistory = true;
    const origHistory = w.reads.historyOrders;
    const historySpy = vi.fn(() => (allowHistory ? origHistory() : new Promise<never>(() => {})));
    w.reads.historyOrders = historySpy;

    // Warm preview succeeds and populates cache, wait: test cold cache first by failing initial history read.
    w.state.fail.add('historyOrders');
    const preview = await w.preview();
    expect(preview.status).toBe(200);
    expect(preview.body.data.executionTime).toEqual({ short: null, long: null });
    expect(historySpy).toHaveBeenCalledTimes(1);

    // Cold cache + hanging historyOrders during 409 preview-changed: must NOT call historyOrders.
    w.state.fail.delete('historyOrders');
    allowHistory = false;
    w.state.fees[1].futureTakerFee = '0.0006';
    const changed = await w.accept(confirm(preview));
    expect(changed.status).toBe(409);
    expect(changed.body.error.label).toBe('preview-changed');
    expect(changed.body.preview.executionTime).toEqual({ short: null, long: null });
    expect(historySpy).toHaveBeenCalledTimes(1);

    // Cold cache + hanging historyOrders during 409 preview-expired: must NOT call historyOrders.
    w.clock.advance(60_000);
    const expired = await w.accept(confirm(preview));
    expect(expired.status).toBe(409);
    expect(expired.body.error.label).toBe('preview-expired');
    expect(expired.body.preview.executionTime).toEqual({ short: null, long: null });
    expect(historySpy).toHaveBeenCalledTimes(1);
  });

  it('reuses already-cached executionTimes on 409 refusals without re-fetching historyOrders', async () => {
    w = fundingWorld({ evidenceTimeoutMs: 50 });
    w.state.historyOrders = [order(SHORT_SYMBOL, 12), order(LONG_SYMBOL, 40)];
    const spy = vi.spyOn(w.reads, 'historyOrders');

    const preview = await w.preview();
    expect(preview.body.data.executionTime).toEqual({
      short: { samples: 1, medianMs: 12, maxMs: 12 },
      long: { samples: 1, medianMs: 40, maxMs: 40 },
    });
    expect(spy).toHaveBeenCalledTimes(1);

    w.state.fees[1].futureTakerFee = '0.0006';
    const refused = await w.accept(confirm(preview));
    expect(refused.status).toBe(409);
    expect(refused.body.preview.executionTime).toEqual({
      short: { samples: 1, medianMs: 12, maxMs: 12 },
      long: { samples: 1, medianMs: 40, maxMs: 40 },
    });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('bounds hanging historyOrders() on POST /api/funding/preview and degrades executionTime to null', async () => {
    w = fundingWorld({ evidenceTimeoutMs: 50 });
    w.reads.historyOrders = () => new Promise(() => {});

    const started = performance.now();
    const preview = await w.preview();
    const elapsed = performance.now() - started;

    expect(preview.status).toBe(200);
    expect(preview.body.data.previewId).toEqual(expect.any(String));
    expect(preview.body.data.executionTime).toEqual({ short: null, long: null });
    expect(elapsed).toBeLessThan(500);
  });

  it('logs one concise diagnostic warning on refused POST /api/funding/intents', async () => {
    w = fundingWorld({ evidenceTimeoutMs: 50 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const preview = await w.preview();
    w.state.openOrders = [{ symbol: LONG_SYMBOL }];

    const res = await w.accept(confirm(preview, 'intent-warn-1'));
    expect(res.status).toBe(409);
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0]?.[0]);
    expect(msg).toContain('intent-warn-1');
    expect(msg).toContain('409');
    expect(msg).toContain('admission-refused');
  });

  it('records evidence elapsed ms in the warning when pre-recheck preview-expired triggers an evidence round', async () => {
    w = fundingWorld({ evidenceTimeoutMs: 50 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const preview = await w.preview();
    w.clock.advance(60_000);

    const res = await w.accept(confirm(preview, 'intent-warn-expired'));
    expect(res.status).toBe(409);
    expect(res.body.error.label).toBe('preview-expired');
    expect(warn).toHaveBeenCalledTimes(1);
    const msg = String(warn.mock.calls[0]?.[0]);
    expect(msg).toContain('intent-warn-expired');
    expect(msg).toContain('409');
    expect(msg).toContain('preview-expired');
    expect(msg).toMatch(/evidence=\d+ms/);
  });
});
