import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    reporters:
      process.stdout.isTTY && process.env.TERM !== 'dumb' && !process.env.CI
        ? ['default']
        : [['dot', { isTTY: false }]],
    projects: [
      {
        test: {
          name: 'unit',
          environment: 'node',
          include: ['tests/unit/**/*.test.ts'],
          setupFiles: ['tests/unit/helpers/setup.ts'],
        },
      },
      {
        test: {
          name: 'sim',
          environment: 'node',
          include: ['tests/bench/**/*.sim.ts'],
          testTimeout: 900_000,
        },
      },
      {
        test: {
          name: 'server',
          environment: 'node',
          include: ['tests/server/**/*.test.ts'],
          setupFiles: ['tests/server/helpers/setup.ts'],
        },
      },
    ],
  },
});
