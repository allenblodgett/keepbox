import { DiscoverySchema } from '@keepbox/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from '../test/harness.ts';

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(() => h.close());

describe('api', () => {
  it('reports liveness and readiness', async () => {
    expect((await h.app.inject('/healthz')).json()).toEqual({ status: 'ok' });
    expect((await h.app.inject('/readyz')).statusCode).toBe(200);
  });

  it('serves a valid discovery document keyed by instance ID', async () => {
    const res = await h.app.inject('/.well-known/cloud-configuration');
    expect(res.statusCode).toBe(200);
    const body = DiscoverySchema.parse(res.json());
    expect(body.apiBaseUrl).toBe('http://cloud.test/api/v1');
    expect(body.apiVersions).toContain('v1');
  });

  it('serves an OpenAPI 3.1 document that includes the auth endpoints', async () => {
    const spec = (await h.app.inject('/api/v1/openapi.json')).json<{
      openapi: string;
      paths: Record<string, unknown>;
    }>();
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.paths).toHaveProperty(['/api/v1/auth/login']);
  });

  it('returns problem+json for unknown routes', async () => {
    const res = await h.app.inject('/api/v1/nope');
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
  });

  it('refuses to register a route without an auth declaration (fail closed)', async () => {
    const fresh = await createHarness({ ready: false });
    try {
      expect(() => fresh.app.get('/api/v1/forgot-to-declare', () => 'oops')).toThrow(
        /no auth declaration/,
      );
    } finally {
      await fresh.close();
    }
  });
});
