import { describe, expect, it } from 'vitest';
import { checkTargetUrl, isPrivateAddress } from './send.ts';
import { newSecret, signatureHeaders, verifySignature } from './sign.ts';

describe('signing', () => {
  it('signs like Standard Webhooks and detects tampering, other keys and stale timestamps', () => {
    const secret = newSecret();
    const headers = signatureHeaders(secret, 'evt_1', '{"a":1}');
    expect(headers['webhook-signature']).toMatch(/^v1,/);
    expect(verifySignature(secret, headers, '{"a":1}')).toBe(true);
    expect(verifySignature(secret, headers, '{"a":2}')).toBe(false);
    expect(verifySignature(newSecret(), headers, '{"a":1}')).toBe(false);
    const old = signatureHeaders(secret, 'evt_1', '{}', new Date(Date.now() - 600_000));
    expect(verifySignature(secret, old, '{}')).toBe(false);
  });
});

describe('targets', () => {
  it('knows private addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.20.0.1',
      '192.168.1.5',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:10.0.0.1',
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111'])
      expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it('wants https and no credentials in the address', () => {
    expect(() => checkTargetUrl('http://example.com/x', false)).toThrow(/https/);
    expect(checkTargetUrl('http://nas.local/x', true).hostname).toBe('nas.local');
    expect(() => checkTargetUrl('https://u:p@example.com/', false)).toThrow(/credentials/);
    expect(() => checkTargetUrl('not a url', false)).toThrow(/full address/);
  });
});
