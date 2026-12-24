import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// S3 test credentials for the Garage-backed upload tests (see README).
if (existsSync('../../.env')) process.loadEnvFile('../../.env');

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
  },
});
