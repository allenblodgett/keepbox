import { describe, expect, it } from 'vitest';
import { currentStep, generateTotpSecret, totpAt, verifyTotp } from './totp.ts';

describe('TOTP codes', () => {
  const secret = generateTotpSecret();
  const now = Date.now();
  const step = currentStep(now);

  it('accepts the current code and its neighbours (clock drift), returning the step', () => {
    expect(verifyTotp(secret, totpAt(secret, step), null, now)).toBe(step);
    expect(verifyTotp(secret, totpAt(secret, step - 1), null, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpAt(secret, step + 1), null, now)).toBe(step + 1);
    expect(verifyTotp(secret, totpAt(secret, step + 2), null, now)).toBeNull();
  });

  it('refuses a code at or before the last one used, so each code works once', () => {
    expect(verifyTotp(secret, totpAt(secret, step), step, now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, step - 1), step, now)).toBeNull();
    expect(verifyTotp(secret, totpAt(secret, step + 1), step, now)).toBe(step + 1);
  });

  it('refuses malformed codes without throwing', () => {
    expect(verifyTotp(secret, '', null, now)).toBeNull();
    expect(verifyTotp(secret, '12345', null, now)).toBeNull();
    expect(verifyTotp(secret, `${totpAt(secret, step)}0`, null, now)).toBeNull();
    expect(verifyTotp(secret, 'ééééé', null, now)).toBeNull();
  });
});
