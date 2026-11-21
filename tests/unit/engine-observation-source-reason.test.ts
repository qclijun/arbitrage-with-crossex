/**
 * Ticket 02 (maker-insta-cancel): the receipt must carry the venue's OWN reason.
 *
 * Live incident 2026-11-21 05:42 +08: the killer fact was `reason: ""` — the
 * venue reported "no reason at all", which is how the lost POC label was
 * identified. These rows only ever exposed `sourceState`, so that fact had to be
 * recovered by calling the venue API by hand afterwards.
 */
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { gateVenue } from '../../src/engine/venueGate';
import type { Clients } from '../../src/core/clients';
import { EngineObservation, observeCall } from '../../src/engine/observation';
import { mkWorld } from './engine-sim';

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function setup() {
  const dir = await mkdtemp(path.join(tmpdir(), 'engine-observation-source-'));
  dirs.push(dir);
  const observation = new EngineObservation(dir, () => {});
  const w = mkWorld({ storePath: path.join(dir, 'ledger.sqlite') });
  w.deps.observation = observation;
  return { dir, observation, w };
}
async function events(dir: string) {
  const files = (await readdir(path.join(dir, 'details'))).sort();
  return (await Promise.all(files.map(f => readFile(path.join(dir, 'details', f), 'utf8'))))
    .join('').trim().split('\n').filter(Boolean).map(s => JSON.parse(s));
}

it('records the venue state AND its own reason verbatim, so an unrested kill explains itself', async () => {
  const { dir, observation, w } = await setup();
  const venue = gateVenue(() => ({ crossEx: {
    createCrossexOrder: async () => ({ body: { orderId: '9' } }),
    // Live shape behind the 2026-11-21 Lighter insta-cancel: accepted, then dead
    // 25 ms later with state CANCELLED and NO reason at all.
    getCrossexOrder: async () => ({ body: { orderId: '9', state: 'CANCELLED', executedQty: '0', executedAvgPrice: '0',
      reason: '', updateTime: '1763000000123' } }),
  } }) as unknown as Clients);
  try {
    await observation.tickPair('deal', async scope => {
      const req = { contract: 'BINANCE_FUTURE_ETH_USDT', side: 'BUY', qty: '1', tif: 'poc', clientText: 'c' } as const;
      await observeCall(scope, 'create', { leg: 'B', client: 'c' }, () => venue.create(req, scope));
    });
    await observation.flush();
    const rows = (await events(dir)).filter(e => e.stage === 'receipt');
    const landed = rows.find(e => e.operation === 'create');
    expect(landed.sourceState).toBe('CANCELLED');
    // An EMPTY venue reason is evidence — it says "the venue reported no reason"
    // rather than "nobody recorded one". A row with no snapshot carries no
    // sourceReason at all.
    expect(landed.sourceReason).toBe('');
    expect(rows.find(e => e.operation === 'sdk-create')).not.toHaveProperty('sourceReason');
  } finally { w.store.close(); await observation.close(); }
});

it('keeps a chatty venue reason on ONE bounded line — truncated, never dropped', async () => {
  const { dir, observation, w } = await setup();
  const venue = gateVenue(() => ({ crossEx: {
    getCrossexOrder: async () => ({ body: { orderId: '9', state: 'REJECT', executedQty: '0', executedAvgPrice: '0',
      reason: `ORDER_POC_IMMEDIATE\ninjected: yes ${'x'.repeat(400)}`, updateTime: '1763000000123' } }),
  } }) as unknown as Clients);
  try {
    await observation.tickPair('deal', async scope => {
      await observeCall(scope, 'order-read', { leg: 'A', client: 'c' }, () => venue.getOrder({ clientText: 'c' }, scope));
    });
    await observation.flush();
    const row = (await events(dir)).find(e => e.stage === 'receipt' && e.operation === 'order-read');
    // Truncated, not dropped: a dropped reason would be indistinguishable from
    // "we never asked", which is the ambiguity this ticket exists to remove.
    expect(row.sourceReason).toHaveLength(200);
    expect(row.sourceReason.startsWith('ORDER_POC_IMMEDIATE injected: yes x')).toBe(true);
    expect(row.sourceReason).not.toContain('\n');
    expect(row.sourceState).toBe('REJECT');
  } finally { w.store.close(); await observation.close(); }
});
