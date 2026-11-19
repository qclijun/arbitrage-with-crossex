/**
 * The server's signed keep-alive pools (docs/ENGINE-SIGNED-POOL.md): the engine's EngineTransport
 * and the funding reads' own pool. One place retires both on a credential commit and closes both
 * on shutdown, so a pool added here cannot be missed by either hook.
 */
import type { AxiosProxyConfig } from 'axios';
import type { Clients } from '../core/clients';
import { EngineTransport } from '../core/engine-transport';
import { createFundingReadPool } from './funding/read-pool';
import type { FundingReads } from './funding/reads';

export const READ_ONLY_SOCKETS = 8;

export interface SignedTransports {
  engine: EngineTransport;
  fundingReads: { reads: FundingReads; transport: EngineTransport };
  readOnly: EngineTransport;
  invalidate(): void;
  close(): Promise<void>;
}

export function createSignedTransports(getClients: () => Clients, getProxy: () => AxiosProxyConfig | undefined): SignedTransports {
  const engine = new EngineTransport(getClients, getProxy);
  const fundingReads = createFundingReadPool(getClients, getProxy);
  const readOnly = new EngineTransport(getClients, getProxy);
  readOnly.configure({ maxSockets: READ_ONLY_SOCKETS, proxyOnly: true });
  return {
    engine,
    fundingReads,
    readOnly,
    /** On a validated credential commit, before the new keys are used. */
    invalidate(): void {
      engine.invalidate();
      fundingReads.transport.invalidate();
      readOnly.invalidate();
    },
    /** On app close: each pool drains its in-flight reads/chains, as EngineTransport.close() does. */
    async close(): Promise<void> {
      await Promise.all([engine.close(), fundingReads.transport.close(), readOnly.close()]);
    },
  };
}
