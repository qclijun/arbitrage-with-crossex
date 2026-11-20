/** Deribit's executedAvgPrice is cut to the tick; the fill average comes from amount/qty. */
import { expect, it } from 'vitest';
import type { Clients } from '../../src/core/clients';
import { gateVenue } from '../../src/engine/venueGate';

const avgOf = async (body: Record<string, string>) => {
  const venue = gateVenue(() => ({ crossEx: { getCrossexOrder: async () => ({ body: { orderId: '7', state: 'FILLED', ...body } }) } }) as unknown as Clients);
  const out = await venue.getOrder({ venueOrderId: '7', clientText: 'c' } as never);
  return (out as { snapshot: { avgFillPrice: string } }).snapshot.avgFillPrice;
};

it('averages fills from executedAmount/executedQty, falling back to executedAvgPrice', async () => {
  // 2026-11-20 DOGE hedge: 2070 @ 0.05801 + 32450 @ 0.05802, venue reported 0.05801.
  expect(await avgOf({ executedQty: '34520', executedAmount: '2002.8297', executedAvgPrice: '0.05801' })).toBe('0.058019400348');
  expect(await avgOf({ executedQty: '1', executedAvgPrice: '101' })).toBe('101');
  expect(await avgOf({ executedQty: '0', executedAmount: '0', executedAvgPrice: '0' })).toBe('0');
});
