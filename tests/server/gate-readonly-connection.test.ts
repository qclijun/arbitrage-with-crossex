import { createHash, createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);

const CERT_DIR = path.resolve('tests/fixtures/engine-signed-pool');
const RUNNER = path.resolve('tests/fixtures/gate-readonly-reuse/runner.ts');

const SECRETS: Record<string, string> = {
  'offline-key': 'offline-secret',
  'second-key': 'second-secret',
};

function gateResponse(url: string) {
  if (url.startsWith('/api/v4/crossex/accounts')) {
    return { user_id: '1001', margin_balance: '1000', initial_margin: '100', maintenance_margin: '50', assets: [] };
  }
  if (url.startsWith('/api/v4/crossex/positions') || url.startsWith('/api/v4/crossex/history_positions')
    || url.startsWith('/api/v4/crossex/account_book') || url.startsWith('/api/v4/crossex/history_trades')
    || url.startsWith('/api/v4/crossex/history_margin_interests') || url.startsWith('/api/v4/crossex/open_orders')
    || url.startsWith('/api/v4/crossex/rule/symbols') || url.startsWith('/api/v4/crossex/rule/risk_limits')) {
    return [];
  }
  if (url.startsWith('/api/v4/crossex/orders/')) {
    return { order_id: 'ord-123', state: 'NEW', text: 'manual-order', executed_qty: '0' };
  }
  return {};
}

it('reuses CONNECT/TLS tunnels for Gate read-only routes, isolates creds/orders, and recovers cleanly', async () => {
  const sockets = new Set<{ destroy(): void }>();
  const seenKeys: string[] = [];
  let rejectProxy = false;
  let connectDelayMs = 0;
  let closeOriginIdleAfterMs = 0;
  let requests = 0;
  let tunnels1 = 0;
  let tunnels2 = 0;

  const track = (socket: { destroy(): void; on(ev: 'close', fn: () => void): unknown }) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  };

  const origin = https.createServer({
    key: readFileSync(path.join(CERT_DIR, 'key.pem')),
    cert: readFileSync(path.join(CERT_DIR, 'cert.pem')),
  }, (req, res) => {
    requests++;
    const key = String(req.headers.key ?? '');
    if (key) {
      const secret = SECRETS[key];
      expect(secret).toBeDefined();
      expect(req.headers['x-gate-size-decimal']).toBe('1');
      expect(req.headers['x-gate-channel-id']).toBe('boros');
      expect(req.headers['proxy-authorization']).toBeUndefined();
      const [pathname, rawQuery = ''] = (req.url ?? '/').split('?', 2);
      const payload = createHash('sha512').update('').digest('hex');
      const signature = [req.method, pathname, rawQuery, payload, req.headers.timestamp].join('\n');
      expect(req.headers.sign).toBe(createHmac('sha512', secret).update(signature).digest('hex'));
      seenKeys.push(key);
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(gateResponse(req.url ?? '/')));
    if (closeOriginIdleAfterMs > 0) {
      setTimeout(() => { req.socket.destroy(); }, closeOriginIdleAfterMs);
    }
  });
  origin.on('connection', track);

  const makeProxy = (onTunnel: () => void) => {
    const proxy = http.createServer();
    proxy.on('connection', (s) => track(s));
    proxy.on('connect', (req, socket, head) => {
      onTunnel();
      expect(req.url).toBe('api.gateio.ws:443');
      if (rejectProxy) {
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        return;
      }
      const open = () => {
        const upstream = net.connect((origin.address() as net.AddressInfo).port, '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        track(upstream);
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
        socket.on('close', () => upstream.destroy());
      };
      if (connectDelayMs > 0) setTimeout(open, connectDelayMs);
      else open();
    });
    return proxy;
  };

  const proxy1 = makeProxy(() => { tunnels1++; });
  const proxy2 = makeProxy(() => { tunnels2++; });

  await Promise.all([
    new Promise<void>((r) => origin.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => proxy1.listen(0, '127.0.0.1', r)),
    new Promise<void>((r) => proxy2.listen(0, '127.0.0.1', r)),
  ]);
  const originPort = (origin.address() as net.AddressInfo).port;
  const proxy1Url = `http://127.0.0.1:${(proxy1.address() as net.AddressInfo).port}`;
  const proxy2Url = `http://127.0.0.1:${(proxy2.address() as net.AddressInfo).port}`;

  const execRunner = async (input: Record<string, unknown>, opts: { proxy?: string; untrusted?: boolean } = {}) => {
    const env = {
      ...process.env,
      GATE_PROXY: opts.proxy ?? proxy1Url,
      NODE_EXTRA_CA_CERTS: opts.untrusted ? '' : path.join(CERT_DIR, 'cert.pem'),
      HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '',
      NO_PROXY: '', no_proxy: '',
    };
    const { stdout } = await run(process.execPath, ['--import', 'tsx', RUNNER, JSON.stringify(input)], {
      cwd: process.cwd(),
      env,
      timeout: 20_000,
    });
    return JSON.parse(stdout);
  };

  try {
    // 1. Consecutive read-only calls reuse a single CONNECT/TLS tunnel, and cred switch creates a new isolated session.
    const startTunnels = tunnels1;
    const reuse = await execRunner({ mode: 'reuse' });
    expect(reuse.statuses).toEqual(Array(13).fill(200));
    expect(tunnels1 - startTunnels).toBe(2); // 1 for initial offline-key session + 1 after cred switch to second-key
    expect(seenKeys.slice(0, 12)).toEqual(Array(12).fill('offline-key'));
    expect(seenKeys[12]).toBe('second-key');

    // 2. Asset-view timing improves on second call once keepAlive tunnel is warm, vs baseline without reuse.
    connectDelayMs = 40;
    const tBaseBefore = tunnels1;
    const baseTiming = await execRunner({ mode: 'asset-timing-baseline' });
    const baseTunnels = tunnels1 - tBaseBefore;
    const tBefore = tunnels1;
    const timing = await execRunner({ mode: 'asset-timing' });
    const reuseTunnels = tunnels1 - tBefore;
    connectDelayMs = 0;
    expect(baseTiming.statuses).toEqual([200, 200]);
    expect(timing.statuses).toEqual([200, 200]);
    expect(reuseTunnels).toBeLessThan(baseTunnels);
    expect(timing.timings[1].gate).toBeLessThan(timing.timings[0].gate);
    expect(timing.timings[1].gate).toBeLessThan(baseTiming.timings[1].gate);

    // 3. Order query (GET /orders/:id) & cancel (DELETE /orders/:id) still use original client, not readOnly pool.
    const tOrderBefore = tunnels1;
    const orderOut = await execRunner({ mode: 'order-routes' });
    expect(orderOut.statuses).toEqual([200, 200]);
    expect(tunnels1 - tOrderBefore).toBe(2); // Axios implicit agent closes socket per order request
    expect(orderOut.readStatsAfterOrders).toMatchObject({ sockets: 0, freeSockets: 0, inFlight: 0 });

    // 4. Upstream closes idle connection -> next request recovers cleanly via a new tunnel.
    closeOriginIdleAfterMs = 20;
    const tIdleBefore = tunnels1;
    const idleOut = await execRunner({ mode: 'idle-close' });
    closeOriginIdleAfterMs = 0;
    expect(idleOut.statuses).toEqual([200, 200]);
    expect(tunnels1 - tIdleBefore).toBe(2);

    // 5. Proxy failure -> fails immediately with no auto-retry, then recovers when proxy is back.
    rejectProxy = true;
    const reqBeforeFail = requests;
    const failOut = await execRunner({ mode: 'proxy-fail' });
    expect(failOut.statuses).toEqual([502]); // bad-gateway / network failure, no retry
    expect(requests).toBe(reqBeforeFail);
    rejectProxy = false;
    const recOut = await execRunner({ mode: 'proxy-fail' });
    expect(recOut.statuses).toEqual([200]);

    // 6. Untrusted CA -> TLS rejects, 0 requests hit origin.
    const reqBeforeTls = requests;
    const tlsOut = await execRunner({ mode: 'untrusted' }, { untrusted: true });
    expect(tlsOut.statuses).toEqual([502]);
    expect(requests).toBe(reqBeforeTls);

    // 7. Proxy config change (proxy1 -> proxy2 -> direct) retires old pools and routes cleanly.
    const p1Before = tunnels1;
    const p2Before = tunnels2;
    const switchOut = await execRunner({ mode: 'proxy-switch', nextProxy: proxy2Url, endpoint: `https://127.0.0.1:${originPort}/api/v4` });
    expect(switchOut.statuses).toEqual([200, 200, 200]);
    expect(tunnels1 - p1Before).toBe(1);
    expect(tunnels2 - p2Before).toBe(1);

    // 8. No proxy configured -> readOnly transport stays bypassed (original clients.crossEx behavior).
    const tNoProxyBefore = tunnels1 + tunnels2;
    const noProxyOut = await execRunner({ mode: 'no-proxy', endpoint: `https://127.0.0.1:${originPort}/api/v4` }, { proxy: '' });
    expect(noProxyOut.statuses).toEqual([200, 200]);
    expect(tunnels1 + tunnels2).toBe(tNoProxyBefore);
    expect(noProxyOut.stats).toMatchObject({ maxSockets: null, sockets: 0, freeSockets: 0 });
  } finally {
    for (const s of sockets) s.destroy();
    await Promise.all([
      new Promise<void>((r) => origin.close(() => r())),
      new Promise<void>((r) => proxy1.close(() => r())),
      new Promise<void>((r) => proxy2.close(() => r())),
    ]);
  }
}, 45_000);
