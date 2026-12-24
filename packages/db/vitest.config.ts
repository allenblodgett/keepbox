import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    // Tests share one database; each builds its own users and spaces.
    fileParallelism: false,
  },
});
