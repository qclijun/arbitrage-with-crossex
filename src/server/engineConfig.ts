/**
 * Engine startup switches — engine-config.json beside the .env (survives updates
 * like disclaimer.json). Read ONCE at boot: no env, HTTP or runtime override.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { EnginePoolOptions } from '../core/engine-transport';

export interface EngineConfig {
  /** Engine signed connection pool. Off unless explicitly and validly enabled: its acceptance gates are still open. */
  signedPool: { enabled: boolean; maxConnections: number };
  /** Shorter tick while a maker is OPEN, so a fill is seen sooner. */
  makerFastPoll: boolean;
  /** Maker-average lower bound for the hedge minNotional check, skipping the hedge book read. */
  hedgeNotionalLowerBound: boolean;
}

export function readEngineConfig(envPath: string): { config: EngineConfig; warnings: string[] } {
  const config: EngineConfig = {
    signedPool: { enabled: false, maxConnections: 4 },
    makerFastPoll: true,
    hedgeNotionalLowerBound: false,
  };
  const warnings: string[] = [];
  const file = path.join(path.dirname(envPath), 'engine-config.json');
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { config, warnings: [`${file} not found; using defaults (signed pool off).`] };
    return { config, warnings: [`${file} is unreadable or not JSON; using defaults (signed pool off).`] };
  }
  if (!isObject(raw)) return { config, warnings: [`${file} must be a JSON object; using defaults (signed pool off).`] };

  for (const key of Object.keys(raw)) {
    if (!(key in config)) warnings.push(`${file}: unknown key "${key}" ignored.`);
  }
  const pool = raw.signedPool;
  if (pool !== undefined) {
    const n = isObject(pool) ? pool.maxConnections : undefined;
    if (isObject(pool) && typeof pool.enabled === 'boolean' && Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 16) {
      config.signedPool = { enabled: pool.enabled, maxConnections: n as number };
    } else {
      warnings.push(`${file}: signedPool needs {"enabled": true|false, "maxConnections": integer 1-16}; signed pool stays off.`);
    }
  }
  for (const key of ['makerFastPoll', 'hedgeNotionalLowerBound'] as const) {
    const v = raw[key];
    if (typeof v === 'boolean') config[key] = v;
    else if (v !== undefined) warnings.push(`${file}: ${key} must be true or false; using default ${config[key]}.`);
  }
  return { config, warnings };
}

/** Argument for EngineTransport.configure() at boot; null keeps the shared CrossEx client. */
export function signedPoolOptions(config: EngineConfig): EnginePoolOptions | null {
  return config.signedPool.enabled ? { maxSockets: config.signedPool.maxConnections } : null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
