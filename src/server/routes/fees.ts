import type { FastifyInstance } from 'fastify';
import { readCrossEx, type AppDeps } from '../app';
import { TTL } from '../cache';

export function feesRoutes(deps: AppDeps) {
  return async function plugin(app: FastifyInstance): Promise<void> {
    app.get('/fees', async (req, reply) => {
      const fresh = (req.query as { fresh?: string }).fresh === '1';
      const { value, stale } = await deps.cache.get(
        'fees',
        TTL.static,
        () => readCrossEx(deps, async (c) => (await c.getCrossexFee()).body),
        { fresh },
      );
      return reply.ok(value, { stale });
    });
  };
}
