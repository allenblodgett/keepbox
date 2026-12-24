import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig } from 'vitest/config';

// Only the S3 test credentials (Garage, see README) for the storage-pool tests;
// nothing else from the developer's .env leaks into the API tests.
if (existsSync('../../.env')) {
  const env = parseEnv(readFileSync('../../.env', 'utf8'));
  for (const [k, v] of Object.entries(env)) {
    if ((k.startsWith('S3_') || k.startsWith('TEST_S3_')) && process.env[k] === undefined)
      process.env[k] = v;
  }
}

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    // Files share one database, and first-run setup can only happen once in it.
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
