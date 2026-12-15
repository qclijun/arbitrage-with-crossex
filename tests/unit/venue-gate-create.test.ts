import { describe, expect, it } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { classifyGateError } from '../../src/core/errors';
import { gateVenue } from '../../src/engine/venueGate';

const refusing = (label: string): Clients =>
  ({
    crossEx: {
      createCrossexOrder: async () => {
        throw { response: { status: 400, data: { label, message: 'Too many order sent for Hyperliquid.' } } };
      },
    },
  }) as unknown as Clients;

describe('gateVenue.create', () => {
  it.each(['TRADE_HYPERLIQUID_ORDER_LIMIT_ERROR', 'TRADE_LIGHTER_ORDER_LIMIT_ERROR'])(
    'reads %s as a definite refusal of kind order-allowance',
    async (label) => {
      const venue = gateVenue(() => refusing(label));
      const out = await venue.create({
        contract: 'HYPERLIQUID_FUTURE_ETH_USDC',
        side: 'BUY',
        qty: '57.803',
        price: '1730.15',
        tif: 'poc',
        clientText: 't-p1.A2',
      });
      expect(out).toEqual({ kind: 'reject', label, message: 'Too many order sent for Hyperliquid.' });
      expect(classifyGateError({ response: { data: { label } } }).category).toBe('order-allowance');
    },
  );

  it('parses createTime and updateTime on confirm read and marks failed confirm reads unconfirmed', async () => {
    const confirmedClients = {
      crossEx: {
        createCrossexOrder: async () => ({ body: { orderId: '101', text: 't-p1.A1' } }),
        getCrossexOrder: async () => ({
          body: {
            orderId: '101',
            state: 'NEW',
            executedQty: '0',
            executedAvgPrice: '0',
            executedAmount: '0',
            reason: '',
            createTime: '1797132372881',
            updateTime: '1797132373068',
          },
        }),
      },
    } as unknown as Clients;
    const okOut = await gateVenue(() => confirmedClients).create({
      contract: 'LIGHTER_FUTURE_BTC_USDC',
      side: 'SELL',
      qty: '0.0416',
      price: '47985.5',
      tif: 'poc',
      clientText: 't-p1.A1',
    });
    expect(okOut).toEqual({
      kind: 'ok',
      snapshot: {
        venueOrderId: '101',
        rawStatus: 'NEW',
        cumQty: '0',
        avgFillPrice: '0',
        reason: '',
        createTime: 1797132372881,
        updateTime: 1797132373068,
      },
    });

    const brokenConfirmClients = {
      crossEx: {
        createCrossexOrder: async () => ({ body: { orderId: '102', text: 't-p1.A2' } }),
        getCrossexOrder: async () => {
          throw new Error('503 confirm failed');
        },
      },
    } as unknown as Clients;
    const unconfOut = await gateVenue(() => brokenConfirmClients).create({
      contract: 'LIGHTER_FUTURE_BTC_USDC',
      side: 'SELL',
      qty: '0.0416',
      price: '47985.5',
      tif: 'poc',
      clientText: 't-p1.A2',
    });
    expect(unconfOut).toEqual({
      kind: 'ok',
      snapshot: {
        venueOrderId: '102',
        rawStatus: 'NEW',
        cumQty: '0',
        avgFillPrice: '0',
        reason: '',
        unconfirmed: true,
      },
    });
  });

  it.each(['RISK_CHECK_MARKET_FORBIDDEN', 'TRADE_DELIST_OPEN_PROHIBITED_ERROR', 'TRADE_SYM_NOT_SUPPORT', 'NOT_BEST_ACCOUNT_ROUTER'])(
    'reads %s as a definite refusal: Gate never created the order',
    async (label) => {
      const venue = gateVenue(() => refusing(label));
      const out = await venue.create({ contract: 'HYPERLIQUID_FUTURE_ETH_USDC', side: 'SELL', qty: '6.87', tif: 'ioc', clientText: 't-p1.A3' });
      expect(out.kind).toBe('reject');
    },
  );

  it('names risk control, not the API key, for RISK_CHECK_MARKET_FORBIDDEN', () => {
    const c = classifyGateError({ response: { data: { label: 'RISK_CHECK_MARKET_FORBIDDEN' } } });
    expect(c.category).toBe('venue-rejected');
    expect(c.message).toMatch(/risk control/);
  });
});
