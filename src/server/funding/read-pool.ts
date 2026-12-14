/**
 * The funding preview/acceptance reads' own keep-alive signed pool: a second EngineTransport
 * instance, apart from the engine's (docs/ENGINE-SIGNED-POOL.md). A preview issues 7 signed
 * reads at once and re-reads every 10 s; 16 sockets let a background preview and a user
 * acceptance (plus historyOrders) run concurrently without queueing.
 * createSignedTransports() (src/server/signed-transports.ts) retires it with the engine's pool on a
 * credential commit and closes both on shutdown. Kept out of reads.ts, which the web build type-checks.
 */
import type { AxiosProxyConfig } from 'axios';
import type { Clients } from '../../core/clients';
import { EngineTransport } from '../../core/engine-transport';
import { gateFundingReads, type FundingReads } from './reads';

export const FUNDING_READ_SOCKETS = 16;

export function createFundingReadPool(getClients: () => Clients, getProxy: () => AxiosProxyConfig | undefined):
  { reads: FundingReads; transport: EngineTransport } {
  const transport = new EngineTransport(getClients, getProxy);
  transport.configure({ maxSockets: FUNDING_READ_SOCKETS });
  return { reads: gateFundingReads(getClients, (fn) => transport.use(fn)), transport };
}
