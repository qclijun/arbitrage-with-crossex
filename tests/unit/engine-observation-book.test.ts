import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { EngineObservation, observeCall } from '../../src/engine/observation';

it('preserves safe public-book failure diagnostics without upstream response text', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'engine-book-observation-'));
  const observation = new EngineObservation(dir, () => {});
  try {
    await observation.tickPair('deal', async scope => {
      await observeCall(scope, 'public-book', {}, async () => ({
        book: null,
        responseBody: 'SECRET_KEY',
        failure: { category: 'http' as const, stage: 'book' as const, httpStatus: 429, errorCode: 'ERR_BAD_REQUEST', elapsedMs: 220 },
      }));
    });
    await observation.flush();
    const files = await readdir(path.join(dir, 'details'));
    const rows = (await Promise.all(files.map(file => readFile(path.join(dir, 'details', file), 'utf8'))))
      .join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(rows.find(row => row.operation === 'public-book' && row.stage === 'receipt')).toMatchObject({
      outcome: 'unknown', httpStatus: 429, errorCategory: 'rate-limit',
      bookFailureCategory: 'http', bookFailureStage: 'book', bookErrorCode: 'ERR_BAD_REQUEST',
    });
    expect(JSON.stringify(rows)).not.toContain('SECRET_KEY');
  } finally {
    await observation.close();
    await rm(dir, { recursive: true, force: true });
  }
});
