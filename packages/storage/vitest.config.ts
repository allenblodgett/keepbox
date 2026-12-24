import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// Local runs pick up the S3 test credentials from the repo's .env (Garage via
// Homebrew; see README). CI provides them as environment variables instead.
if (existsSync('../../.env')) process.loadEnvFile('../../.env');

export default defineConfig({
  test: {
    testTimeout: 60_000,
  },
});
