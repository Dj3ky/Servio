import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // The config module requires these at import; tests never connect to a database
    env: {
      DATABASE_URL: 'postgresql://test:test@localhost:5432/servio_test',
      JWT_SECRET: 'test_jwt_secret_for_unit_tests_only',
      ENCRYPTION_KEY: '0000000000000000000000000000000000000000000000000000000000000001',
      TZ: 'Europe/Ljubljana',
    },
  },
});
