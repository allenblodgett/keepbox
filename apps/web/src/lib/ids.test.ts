import { describe, expect, it } from 'vitest';
import { idParam } from './ids';

describe('idParam', () => {
  it('keeps UUIDs', () => {
    expect(idParam('0b6f3c1e-8a2d-4f5b-9c7e-1d2a3b4c5d6e')).toBe(
      '0b6f3c1e-8a2d-4f5b-9c7e-1d2a3b4c5d6e',
    );
  });
  it('drops anything else', () => {
    for (const v of [
      null,
      undefined,
      '',
      '../../auth/tokens',
      'abc',
      '0b6f3c1e-8a2d-4f5b-9c7e-1d2a3b4c5d6e/../x',
      '0b6f3c1e-8a2d-4f5b-9c7e-1d2a3b4c5d6e?x=1',
    ])
      expect(idParam(v)).toBeNull();
  });
});
