/** Signed keep-alive transport: the engine's, and a separate instance for the funding reads
 * (src/server/funding/read-pool.ts). Selection is explicit; no production enablement here. */
import { AsyncLocalStorage } from 'node:async_hooks';
import https from 'node:https';
import axios, { type AxiosProxyConfig } from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import type { CrossExApi } from 'gate-api';
import { GATE_HTTP_TIMEOUT_MS, keepAliveAgentOptions, proxyRouteOf, type Clients } from './clients';

export interface EnginePoolOptions { maxSockets: number; proxyOnly?: boolean }
export type WithEngineClient = <T>(fn: (client: CrossExApi) => Promise<T>) => Promise<T>;

const requestSignals = new AsyncLocalStorage<AbortSignal>();

/** Run `fn` with an AbortSignal attached to every EngineTransport Axios call inside it. */
export function withRequestSignal<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  return requestSignals.run(signal, fn);
}

class Session {
  private readonly agent: https.Agent;
  private readonly client: CrossExApi;
  private inFlight = 0;
  private retired = false;
  private resolveClosed!: () => void;
  readonly closed = new Promise<void>(resolve => { this.resolveClosed = resolve; });

  constructor(readonly clients: Clients, readonly route: string | undefined, readonly maxSockets: number) {
    if (new URL(clients.api.basePath).protocol !== 'https:') throw new Error('Engine signed endpoint requires TLS');
    const options = keepAliveAgentOptions(maxSockets);
    if (route && !['http:', 'https:'].includes(new URL(route).protocol)) {
      throw new Error('Unsupported engine proxy protocol');
    }
    this.agent = route ? new HttpsProxyAgent(route, options) : new https.Agent(options);
    try {
      if (!clients.engineClient) throw new Error('Engine transport factory unavailable');
      const http = axios.create({
        // Same SDK timeout; coverage of queue/CONNECT/TLS is not an E2E guarantee.
        timeout: GATE_HTTP_TIMEOUT_MS, proxy: false, httpsAgent: this.agent,
        // A signed redirect must not send KEY/SIGN to another origin.
        maxRedirects: 0,
      });
      http.interceptors.request.use((config) => {
        const signal = requestSignals.getStore();
        if (signal) {
          config.signal = config.signal ? AbortSignal.any([config.signal as AbortSignal, signal]) : signal;
        }
        return config;
      });
      this.client = clients.engineClient(http);
    } catch (err) { this.agent.destroy(); throw err; }
  }

  async use<T>(fn: (client: CrossExApi) => Promise<T>): Promise<T> {
    if (this.retired) throw new Error('Engine transport retired');
    this.inFlight++;
    try { return await fn(this.client); }
    finally { this.inFlight--; this.release(); }
  }

  retire(): Promise<void> {
    this.retired = true;
    this.release();
    return this.closed;
  }

  private release(): void {
    if (this.retired && this.inFlight === 0) {
      this.agent.destroy();
      this.resolveClosed();
    }
  }

  stats() {
    const count = (entries: Record<string, unknown[] | undefined>) =>
      Object.values(entries).reduce((sum, values) => sum + (values?.length ?? 0), 0);
    return { maxSockets: this.maxSockets, inFlight: this.inFlight, retired: this.retired,
      sockets: count(this.agent.sockets), freeSockets: count(this.agent.freeSockets),
      queued: count(this.agent.requests) };
  }
}

/** Each instance owns one consumer's sessions: the engine's, or (a separate instance) the funding
 * preview/acceptance reads'. Never candidates/UI/Spot/Futures/public clients.
 * One lease spans an entire Venue operation, including create's confirmation.
 * Retired sessions accept no new operations; already leased chains keep their account.
 */
export class EngineTransport {
  private selection: EnginePoolOptions | null = null;
  private current?: Session;
  private readonly draining = new Set<Session>();
  private closed = false;

  constructor(private readonly getClients: () => Clients,
    private readonly getProxy: () => AxiosProxyConfig | undefined = () => undefined) {}

  configure(options: EnginePoolOptions | null): void {
    if (this.closed) throw new Error('Engine transport closed');
    if (options && (!Number.isInteger(options.maxSockets) || options.maxSockets < 1 || options.maxSockets > 16)) {
      throw new Error('Engine pool requires an explicit socket limit from 1 to 16');
    }
    if (this.selection?.maxSockets === options?.maxSockets && this.selection?.proxyOnly === options?.proxyOnly) return;
    this.invalidate();
    this.selection = options ? { ...options } : null;
  }

  /** Called on validated credential commit; lazy construction means rejected
   * candidates and busy-return paths allocate no dedicated sockets or SDKs. */
  invalidate(): void {
    const old = this.current;
    this.current = undefined;
    if (!old) return;
    const drained = old.retire();
    this.draining.add(old);
    void drained.then(() => this.draining.delete(old));
  }

  async use<T>(fn: (client: CrossExApi) => Promise<T>): Promise<T> {
    if (this.closed) throw new Error('Engine transport closed');
    const clients = this.getClients();
    if (!this.selection) return fn(clients.crossEx);
    const route = proxyRouteOf(this.getProxy(), clients.api.basePath);
    if (this.selection.proxyOnly && !route) {
      this.invalidate();
      return fn(clients.crossEx);
    }
    if (this.current?.clients !== clients || this.current?.route !== route) {
      this.invalidate();
      this.current = new Session(clients, route, this.selection.maxSockets);
    }
    return this.current!.use(fn);
  }

  stats() {
    const sessions = [...this.draining, ...(this.current ? [this.current] : [])].map(session => session.stats());
    const total = (key: 'inFlight' | 'sockets' | 'freeSockets' | 'queued' | 'maxSockets') =>
      sessions.reduce((sum, session) => sum + session[key], 0);
    return { maxSockets: this.current?.maxSockets ?? null, retiringSessions: this.draining.size,
      socketLimitAcrossSessions: total('maxSockets'), inFlight: total('inFlight'),
      sockets: total('sockets'), freeSockets: total('freeSockets'), queued: total('queued') };
  }

  async close(): Promise<void> {
    this.closed = true;
    this.invalidate();
    await Promise.all([...this.draining].map(session => session.closed));
  }
}
