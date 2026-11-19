import { randomUUID } from 'node:crypto';
import type { RiskScope } from '../core/risk';
import type { ReadEvidence } from '../../web/src/api/client';
import type { AssetViewResponse } from '../../web/src/api/types';
import type { AppDeps } from './app';

export interface SharedAssetSnapshot {
  scope: RiskScope;
  data?: AssetViewResponse;
  meta?: ReadEvidence;
  ok: boolean;
}

const snapshots = new WeakMap<AppDeps, Map<string, SharedAssetSnapshot>>();

export function registerSharedAssetSnapshot(deps: AppDeps, snapshot: SharedAssetSnapshot): string {
  let map = snapshots.get(deps);
  if (!map) {
    map = new Map();
    snapshots.set(deps, map);
  }
  const token = randomUUID();
  map.set(token, snapshot);
  return token;
}

export function consumeSharedAssetSnapshot(deps: AppDeps, token: string): SharedAssetSnapshot | undefined {
  const map = snapshots.get(deps);
  if (!map) return undefined;
  const entry = map.get(token);
  map.delete(token);
  return entry;
}

export function deleteSharedAssetSnapshot(deps: AppDeps, token: string): void {
  snapshots.get(deps)?.delete(token);
}
