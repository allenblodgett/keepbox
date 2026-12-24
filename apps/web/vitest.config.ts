import { defineConfig } from 'vitest/config';

// Unit tests for client-side logic (layouts, helpers). Browser journeys are Playwright (e2e/).
export default defineConfig({
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
