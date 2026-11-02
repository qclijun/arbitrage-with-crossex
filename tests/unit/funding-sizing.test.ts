import type { Symbol as RuleSymbol } from 'gate-api';
import { describe, expect, it } from 'vitest';
import type { Blocker } from '../../src/server/funding/gates';
import type { PreviewRequest } from '../../src/server/funding/request';
import { size } from '../../src/server/funding/sizing';

const rule = (symbol: string, minNotional: unknown) => ({
  symbol, state: 'live', businessType: 'FUTURE', lotSize: '0.0001', minSize: '0.0001', minNotional, tickSize: '0.1',
}) as unknown as RuleSymbol;
const req = {
  short: { symbol: 'HYPERLIQUID_FUTURE_BTC_USDC' }, long: { symbol: 'GATE_FUTURE_BTC_USDT' }, quantity: '0.1291', makerLeg: 'short',
} as unknown as PreviewRequest;

describe('funding sizing rules', () => {
  it('reads a null min_notional (Gate futures) as no floor', () => {
    const out: Blocker[] = [];
    const s = size(req, { short: rule(req.short.symbol, '10'), long: rule(req.long.symbol, null) }, out);
    expect(out).toEqual([]);
    expect(s.qty).toBe('0.1291');
    expect(s.specs?.long.minNotional).toBe('0');
  });

  it('still rejects a malformed min_notional', () => {
    const out: Blocker[] = [];
    size(req, { short: rule(req.short.symbol, '10'), long: rule(req.long.symbol, '1e-3') }, out);
    expect(out.map((b) => b.code)).toEqual(['rules-invalid']);
  });
});
