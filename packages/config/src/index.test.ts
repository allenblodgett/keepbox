import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './index.ts';

const required = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  APP_SECRET: 'x'.repeat(32),
};

describe('loadConfig', () => {
  it('applies defaults when only required values are set', () => {
    const config = loadConfig(required);
    expect(config.API_PORT).toBe(4000);
    expect(config.STORAGE_DRIVER).toBe('local');
    expect(config.NODE_ENV).toBe('development');
  });

  it('resolves a relative local storage root against the project root, the same for every app', () => {
    const root = resolve(import.meta.dirname, '../../..');
    const fromHere = loadConfig({
      ...required,
      STORAGE_LOCAL_ROOT: './data/blobs',
    }).STORAGE_LOCAL_ROOT;
    expect(fromHere).toBe(join(root, 'data/blobs'));
    const cwd = process.cwd();
    try {
      process.chdir(join(root, 'apps'));
      expect(
        loadConfig({ ...required, STORAGE_LOCAL_ROOT: './data/blobs' }).STORAGE_LOCAL_ROOT,
      ).toBe(fromHere);
    } finally {
      process.chdir(cwd);
    }
    expect(
      loadConfig({ ...required, STORAGE_LOCAL_ROOT: '/srv/cloud/blobs' }).STORAGE_LOCAL_ROOT,
    ).toBe('/srv/cloud/blobs');
  });

  it('coerces numeric ports', () => {
    const config = loadConfig({ ...required, API_PORT: '8080' });
    expect(config.API_PORT).toBe(8080);
  });

  it('fails fast with a readable message', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://localhost/db', API_PORT: 'nope' })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...required, APP_SECRET: 'short' })).toThrow(/APP_SECRET/);
    expect(() => loadConfig({ ...required, STORAGE_DRIVER: 's3' })).toThrow(/S3_BUCKET/);
  });
});
