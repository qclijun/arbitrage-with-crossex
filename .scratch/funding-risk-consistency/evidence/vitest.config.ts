export default {
  root: process.cwd(),
  test: {
    environment: 'node',
    include: ['.scratch/funding-risk-consistency/evidence/repro.test.ts'],
    setupFiles: ['tests/server/helpers/setup.ts'],
    fileParallelism: false,
  },
};
