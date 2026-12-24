import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHealthServer } from './health.ts';

let close: (() => void) | undefined;
afterEach(() => close?.());

async function start(checks: Record<string, () => Promise<void>>) {
  const server = createHealthServer(checks);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  close = () => server.close();
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe('worker health server', () => {
  it('is live', async () => {
    const base = await start({});
    const res = await fetch(`${base}/healthz`);
    expect(res.status).toBe(200);
  });

  it('reports failing dependencies', async () => {
    const base = await start({
      postgres: () => Promise.resolve(),
      valkey: () => Promise.reject(new Error('down')),
    });
    const res = await fetch(`${base}/readyz`);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: 'not_ready',
      checks: { postgres: 'ok', valkey: 'failing' },
    });
  });
});
