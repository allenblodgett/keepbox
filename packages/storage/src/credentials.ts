import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Encryption for storage credentials at rest (CLOUD-38). AES-256-GCM with a
 * key derived from APP_SECRET by HKDF, so a database dump alone never reveals
 * provider keys. The purpose string is bound in as associated data, so a
 * sealed value can't be replayed as some other kind of secret.
 *
 * Format: `v1.<iv>.<ciphertext>.<tag>` (base64url parts).
 */
const VERSION = 'v1';

function keyFor(appSecret: string): Buffer {
  return Buffer.from(hkdfSync('sha256', appSecret, 'cloud', 'storage-credentials v1', 32));
}

export function sealSecret(appSecret: string, plaintext: string, purpose = 'storage'): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFor(appSecret), iv);
  cipher.setAAD(Buffer.from(purpose));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [VERSION, iv, ct, cipher.getAuthTag()]
    .map((p) => (typeof p === 'string' ? p : p.toString('base64url')))
    .join('.');
}

export class SecretDecryptionError extends Error {
  override name = 'SecretDecryptionError';
}

export function openSecret(appSecret: string, sealed: string, purpose = 'storage'): string {
  const [version, iv, ct, tag] = sealed.split('.');
  if (version !== VERSION || !iv || ct === undefined || !tag) {
    throw new SecretDecryptionError('Unrecognised sealed secret');
  }
  try {
    const decipher = createDecipheriv(
      'aes-256-gcm',
      keyFor(appSecret),
      Buffer.from(iv, 'base64url'),
    );
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ct, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    // Wrong APP_SECRET or tampered data: GCM authentication failed.
    throw new SecretDecryptionError(
      'Stored credentials could not be decrypted (has APP_SECRET changed?)',
    );
  }
}
