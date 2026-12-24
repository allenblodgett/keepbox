import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchJson, isPrivateAddress, send } from './send.ts';

describe('private addresses in IPv6 clothing', () => {
  it('unwraps IPv4-mapped, IPv4-compatible, NAT64 and 6to4 addresses', () => {
    for (const ip of [
      '::ffff:127.0.0.1',
      '::ffff:7f00:1', // how URL writes [::ffff:127.0.0.1]
      '::ffff:a9fe:a9fe', // 169.254.169.254
      '::ffff:a00:1', // 10.0.0.1
      '::ffff:c0a8:101', // 192.168.1.1
      '0:0:0:0:0:ffff:7f00:1',
      '::7f00:1', // IPv4-compatible 127.0.0.1
      '::a9fe:a9fe',
      '::',
      '64:ff9b::7f00:1', // NAT64 → 127.0.0.1
      '64:ff9b::a9fe:a9fe',
      '64:ff9b:1::1', // local-use NAT64
      '2002:7f00:1::1', // 6to4 of 127.0.0.1
      '2001:db8::1',
      'fec0::1',
      'ff02::1',
      'fe80::1%en0',
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of [
      '192.0.0.1',
      '198.18.0.1',
      '198.19.255.255',
      '203.0.113.9',
      '255.255.255.255',
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of [
      '::ffff:8.8.8.8',
      '::ffff:808:808',
      '64:ff9b::808:808', // NAT64 to a public host is fine
      '2002:808:808::1',
      '2606:4700::1111',
      '2a00:1450:4001::200e',
    ])
      expect(isPrivateAddress(ip), ip).toBe(false);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
  });

  it('refuses literal targets that hide a private address, without connecting', async () => {
    for (const url of [
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:a9fe:a9fe]/latest/meta-data',
      'https://[::ffff:c0a8:0101]:8443/',
      'https://[64:ff9b::a00:1]/',
      'https://[::7f00:1]/',
    ])
      await expect(send(url, {}, '{}', { allowPrivate: false }), url).rejects.toThrow(
        /private network/,
      );
  });
});

describe('slow and chatty receivers', () => {
  let server: Server | null = null;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
    server = null;
  });
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    server = createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  };

  it('gives up on an answer that trickles in, at a hard deadline', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      // A byte every 100 ms, forever: never idle long enough for a socket timeout.
      const timer = setInterval(() => res.write('x'), 100);
      res.on('close', () => clearInterval(timer));
    });
    const started = Date.now();
    // The first kilobyte would end it, so keep under that: 500 ms ≈ 5 bytes.
    await expect(send(url, {}, '{}', { allowPrivate: true, timeoutMs: 500 })).rejects.toThrow(
      /No complete answer/,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(fetchJson(url, { allowPrivate: true, timeoutMs: 500 })).rejects.toThrow(
      /No complete answer/,
    );
  });

  it('gives up on headers that never come', async () => {
    const url = await listen(() => {
      // Never answers.
    });
    await expect(send(url, {}, '{}', { allowPrivate: true, timeoutMs: 300 })).rejects.toThrow(
      /No complete answer/,
    );
  });

  it('reads only the first kilobyte of a delivery’s answer', async () => {
    let closed = false;
    const url = await listen((_req, res) => {
      res.writeHead(500, { 'content-type': 'text/plain' });
      // An endless body: done only because the sender stops reading.
      const chunk = 'y'.repeat(16 * 1024);
      const timer = setInterval(() => res.write(chunk), 5);
      res.on('close', () => {
        closed = true;
        clearInterval(timer);
      });
    });
    const result = await send(url, {}, '{}', { allowPrivate: true, timeoutMs: 5_000 });
    expect(result.status).toBe(500);
    expect(result.excerpt.length).toBeLessThanOrEqual(1000);
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(true);
  });

  it('refuses an oversized JSON document', async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ a: 'z'.repeat(5_000) }));
    });
    await expect(fetchJson(url, { allowPrivate: true, maxBytes: 1_000 })).rejects.toThrow(
      /too large/,
    );
    expect(((await fetchJson(url, { allowPrivate: true })) as { a: string }).a).toHaveLength(5_000);
  });
});
