/** The funding reads' own keep-alive pool, as the server wires it (docs/ENGINE-SIGNED-POOL.md). */
import nock from 'nock';
import { afterEach, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { createFundingReadPool, FUNDING_READ_SOCKETS } from '../../src/server/funding/read-pool';
import { gate, TEST_KEY, TEST_SECRET } from './helpers/gate-nock';

afterEach(() => nock.cleanAll());

it('reads through 8 pooled sockets, retires on credential commit, and refuses reads once closed', async () => {
  gate().persist().get('/api/v4/crossex/accounts').query(true).reply(200, { user_id: 1 });
  let clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  const pool = createFundingReadPool(() => clients, () => undefined);

  expect(await pool.reads.account()).toMatchObject({ userId: 1 });
  expect(pool.transport.stats()).toMatchObject({ maxSockets: FUNDING_READ_SOCKETS, socketLimitAcrossSessions: 8 });

  pool.transport.invalidate(); // what setClients does on a credential commit
  expect(pool.transport.stats().maxSockets).toBeNull();
  clients = makeClients({ key: TEST_KEY, secret: TEST_SECRET });
  expect(await pool.reads.account()).toMatchObject({ userId: 1 });
  expect(pool.transport.stats().maxSockets).toBe(8);

  await pool.transport.close(); // what onClose does
  await expect(pool.reads.account()).rejects.toThrow(/closed/);
  expect(pool.transport.stats()).toMatchObject({ maxSockets: null, retiringSessions: 0 });
});
