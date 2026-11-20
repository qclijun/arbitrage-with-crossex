/**
 * Startup engine config: engine-config.json beside the .env, read once at boot.
 * Missing file -> defaults + one warning; any invalid item -> that item's default + a warning.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeClients } from '../../src/core/clients';
import { EngineTransport } from '../../src/core/engine-transport';
import { readEngineConfig, signedPoolOptions } from '../../src/server/engineConfig';

const DEFAULTS = {
  signedPool: { enabled: false, maxConnections: 4 },
  makerFastPoll: true,
  makerFastPollMs: 150,
  hedgeNotionalLowerBound: false,
  skipUnrelatedMakerWait: false,
  backgroundEntryQuote: false,
};

function envWith(content?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'engine-config-'));
  if (content !== undefined) writeFileSync(path.join(dir, 'engine-config.json'), content);
  return path.join(dir, '.env');
}

describe('readEngineConfig', () => {
  it('missing file -> all defaults (signed pool off) and one warning', () => {
    const { config, warnings } = readEngineConfig(envWith());
    expect(config).toEqual(DEFAULTS);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/engine-config\.json not found.*signed pool off/);
  });

  it('valid file -> every key honored, no warnings', () => {
    const file = '{"signedPool":{"enabled":true,"maxConnections":16},"makerFastPoll":false,"hedgeNotionalLowerBound":true,"skipUnrelatedMakerWait":true,"backgroundEntryQuote":true}';
    expect(readEngineConfig(envWith(file))).toEqual({
      config: { ...DEFAULTS, signedPool: { enabled: true, maxConnections: 16 }, makerFastPoll: false, hedgeNotionalLowerBound: true, skipUnrelatedMakerWait: true, backgroundEntryQuote: true },
      warnings: [],
    });
  });

  it('keys left out keep their defaults silently', () => {
    expect(readEngineConfig(envWith('{"signedPool":{"enabled":true,"maxConnections":1}}'))).toEqual({
      config: { ...DEFAULTS, signedPool: { enabled: true, maxConnections: 1 } },
      warnings: [],
    });
  });

  it.each([0, 17, 1.5, '4', null])('maxConnections %j -> signed pool stays off, other keys honored, warns', n => {
    const file = JSON.stringify({ signedPool: { enabled: true, maxConnections: n }, makerFastPoll: false });
    const { config, warnings } = readEngineConfig(envWith(file));
    expect(config).toEqual({ ...DEFAULTS, makerFastPoll: false });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/signedPool/);
  });

  it.each([
    ['signedPool.enabled', { signedPool: { enabled: 'true', maxConnections: 4 } }, /signedPool/],
    ['signedPool not an object', { signedPool: true }, /signedPool/],
    ['makerFastPoll', { makerFastPoll: 'false' }, /makerFastPoll/],
    ['hedgeNotionalLowerBound', { hedgeNotionalLowerBound: 1 }, /hedgeNotionalLowerBound/],
    ['skipUnrelatedMakerWait', { skipUnrelatedMakerWait: 'true' }, /skipUnrelatedMakerWait/],
    ['backgroundEntryQuote', { backgroundEntryQuote: 1 }, /backgroundEntryQuote/],
    ['makerFastPollMs below 150', { makerFastPollMs: 100 }, /makerFastPollMs/],
    ['makerFastPollMs above 1000', { makerFastPollMs: 1001 }, /makerFastPollMs/],
    ['makerFastPollMs fractional', { makerFastPollMs: 300.5 }, /makerFastPollMs/],
    ['makerFastPollMs string', { makerFastPollMs: '500' }, /makerFastPollMs/],
    ['unknown key', { makerFastpoll: false }, /makerFastpoll/],
  ])('invalid %s -> that item default + warning', (_name, body, warning) => {
    const { config, warnings } = readEngineConfig(envWith(JSON.stringify(body)));
    expect(config).toEqual(DEFAULTS);
    expect(warnings).toEqual([expect.stringMatching(warning)]);
  });

  it.each([150, 500, 1000])('makerFastPollMs %i is accepted', ms => {
    const { config, warnings } = readEngineConfig(envWith(JSON.stringify({ makerFastPollMs: ms })));
    expect(config).toEqual({ ...DEFAULTS, makerFastPollMs: ms });
    expect(warnings).toEqual([]);
  });

  it.each(['{not json', '[]', '"on"'])('unparseable or non-object file %j -> all defaults + warning', content => {
    const { config, warnings } = readEngineConfig(envWith(content));
    expect(config).toEqual(DEFAULTS);
    expect(warnings).toHaveLength(1);
  });
});

describe('signedPoolOptions -> EngineTransport (boot wiring)', () => {
  const clients = makeClients({ key: 'k', secret: 's' });
  const engineClient = async (content?: string) => {
    const owner = new EngineTransport(() => clients);
    owner.configure(signedPoolOptions(readEngineConfig(envWith(content)).config));
    const client = await owner.use(async c => c);
    await owner.close();
    return client;
  };

  it.each([
    ['missing file', undefined],
    ['enabled:false', '{"signedPool":{"enabled":false,"maxConnections":8}}'],
    ['invalid maxConnections', '{"signedPool":{"enabled":true,"maxConnections":0}}'],
    ['unparseable file', '{not json'],
  ])('%s -> pool off: engine uses the shared CrossEx client', async (_name, content) => {
    expect(await engineClient(content)).toBe(clients.crossEx);
  });

  it('enabled with a valid limit -> dedicated pooled client with that socket limit', async () => {
    expect(await engineClient('{"signedPool":{"enabled":true,"maxConnections":3}}')).not.toBe(clients.crossEx);
    expect(signedPoolOptions({ ...DEFAULTS, signedPool: { enabled: true, maxConnections: 3 } })).toEqual({ maxSockets: 3 });
  });
});
