import { describe, expect, it } from 'vitest';
import {
  generateRecoveryCode,
  hashPassword,
  needsRehash,
  normalizeRecoveryCode,
  SecretBox,
  verifyPassword,
} from './crypto.ts';
import { base32Decode, base32Encode, totpAt, verifyTotp } from './totp.ts';

describe('password hashing', () => {
  it('produces salted argon2id PHC strings that verify', async () => {
    const a = await hashPassword('correct horse battery staple');
    const b = await hashPassword('correct horse battery staple');
    expect(a).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(a).not.toBe(b);
    expect(await verifyPassword(a, 'correct horse battery staple')).toBe(true);
    expect(await verifyPassword(a, 'correct horse battery stapler')).toBe(false);
    expect(needsRehash(a)).toBe(false);
  });

  it('flags weaker legacy parameters for upgrade and rejects junk', async () => {
    expect(needsRehash('$argon2id$v=19$m=4096,t=1,p=1$c2FsdHNhbHQ$aGFzaGhhc2g')).toBe(true);
    expect(await verifyPassword('not-a-hash', 'x')).toBe(false);
  });
});

describe('SecretBox', () => {
  it('round-trips and detects tampering', () => {
    const box = new SecretBox('a'.repeat(32));
    const sealed = box.encrypt('JBSWY3DPEHPK3PXP');
    expect(sealed).not.toContain('JBSWY3DPEHPK3PXP');
    expect(box.decrypt(sealed)).toBe('JBSWY3DPEHPK3PXP');
    const parts = sealed.split('.');
    parts[3] = Buffer.from('tampered').toString('base64url');
    expect(() => box.decrypt(parts.join('.'))).toThrow();
    expect(() => new SecretBox('b'.repeat(32)).decrypt(sealed)).toThrow();
  });
});

describe('TOTP (RFC 6238)', () => {
  // RFC 6238 appendix B test secret ("12345678901234567890"), SHA-1, truncated to 6 digits.
  const secret = base32Encode(Buffer.from('12345678901234567890'));

  it('matches the RFC test vectors', () => {
    expect(totpAt(secret, Math.floor(59 / 30))).toBe('287082');
    expect(totpAt(secret, Math.floor(1111111109 / 30))).toBe('081804');
    expect(totpAt(secret, Math.floor(2000000000 / 30))).toBe('279037');
    expect(base32Decode(secret).toString()).toBe('12345678901234567890');
  });

  it('accepts ±1 step of drift and refuses replays', () => {
    const now = 1_111_111_109_000;
    const step = Math.floor(now / 30_000);
    expect(verifyTotp(secret, totpAt(secret, step - 1), null, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpAt(secret, step + 2), null, now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, step), step, now)).toBeNull();
  });
});

describe('recovery codes', () => {
  it('are readable and normalise for entry', () => {
    const code = generateRecoveryCode();
    expect(code).toMatch(/^[a-z2-9]{5}-[a-z2-9]{5}$/);
    expect(normalizeRecoveryCode(code.toUpperCase().replace('-', ' '))).toBe(code.replace('-', ''));
  });
});
