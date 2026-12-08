module.exports = {
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/tests/env.setup.js'],
  testMatch: ['<rootDir>/tests/**/*.test.js'],
  testTimeout: 15000,
  // Every test file shares the one test database: files run in parallel deadlock each other and count each other's
  // rows (activity_log, shop_id checks). One worker, so a bare `npx jest` behaves like `npm test`.
  maxWorkers: 1,
};
