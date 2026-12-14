/** createSignedTransports(): the engine's and the funding reads' signed pools, retired and closed together
 * (docs/ENGINE-SIGNED-POOL.md). index.ts makes one call per hook into it; those call sites are not booted here. */
import nock from 'nock';
import { afterEach, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { FUNDING_READ_SOCKETS } from '../../src/server/funding/read-pool';
import { createSignedTransports } from '../../src/server/signed-transports';
import { gate, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';

afterEach(() => nock.cleanAll());

/** Production's engine-config.json signedPool.maxConnections (2026-11-08). */
const ENGINE_SOCKETS = 4;

it('funding reads use their own 16-socket pool; a credential commit retires both pools and close shuts both', async () => {
  expect(FUNDING_READ_SOCKETS).toBe(16);
  gate().persist().get('/api/v4/crossex/accounts').query(true).reply(200, { user_id: 1 });
  let clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  const transports = createSignedTransports(() => clients, () => undefined);
  transports.engine.configure({ maxSockets: ENGINE_SOCKETS }); // as engine-config.json signedPool does at boot
  const engineRead = () => transports.engine.use((c) => c.getCrossexAccount());
  try {
    expect(await transports.fundingReads.reads.account()).toMatchObject({ userId: 1 });
    await engineRead();
    expect(transports.fundingReads.transport.stats())
      .toMatchObject({ maxSockets: FUNDING_READ_SOCKETS, socketLimitAcrossSessions: FUNDING_READ_SOCKETS });
    expect(transports.engine.stats()).toMatchObject({ maxSockets: ENGINE_SOCKETS });

    transports.invalidate(); // setClients, on a credential commit
    expect(transports.fundingReads.transport.stats().maxSockets).toBeNull();
    expect(transports.engine.stats().maxSockets).toBeNull();
    clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
    expect(await transports.fundingReads.reads.account()).toMatchObject({ userId: 1 });
    expect(transports.fundingReads.transport.stats().maxSockets).toBe(FUNDING_READ_SOCKETS);
  } finally {
    await transports.close(); // onClose
  }
  await expect(transports.fundingReads.reads.account()).rejects.toThrow(/closed/);
  await expect(engineRead()).rejects.toThrow(/closed/);
  await expect(transports.readOnly.use((c) => c.getCrossexAccount())).rejects.toThrow(/closed/);
  for (const pool of [transports.fundingReads.transport, transports.engine, transports.readOnly]) {
    expect(pool.stats()).toMatchObject({ maxSockets: null, retiringSessions: 0 });
  }
});
