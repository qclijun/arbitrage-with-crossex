import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Store } from '../../src/engine/db';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

it('acks only cleared global alerts under the prefix', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-cleared-'));
  dirs.push(d);
  const store = new Store(path.join(d, 'deals.sqlite'), { programVersion: '1.0.0' });
  const cfg = '/x/engine-config.json';
  store.alert('warn', null, `${cfg} not found; using defaults (signed pool off).`, 1, { once: true });
  store.alert('warn', null, `${cfg}: unknown key "a" ignored.`, 2, { once: true });
  store.alert('warn', 'p1', `${cfg} pair-scoped`, 3);
  store.alert('warn', null, 'unrelated', 4);

  store.ackClearedAlerts(cfg, [`${cfg}: unknown key "a" ignored.`]);

  const unacked = store.listAlerts({ unackedOnly: true }).map((a) => a.message);
  expect(unacked).not.toContain(`${cfg} not found; using defaults (signed pool off).`);
  expect(unacked).toEqual(expect.arrayContaining([`${cfg}: unknown key "a" ignored.`, `${cfg} pair-scoped`, 'unrelated']));
});
