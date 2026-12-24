import { describe, expect, it } from 'vitest';
import { safeNext } from './safe-next';

describe('safeNext', () => {
  it('keeps paths on this site', () => {
    expect(safeNext('/')).toBe('/');
    expect(safeNext('/files?folder=abc#x')).toBe('/files?folder=abc#x');
    expect(safeNext('/login/client?flow=123')).toBe('/login/client?flow=123');
    expect(safeNext('/a/b', 'https://cloud.example')).toBe('/a/b');
  });

  it('rejects anything that leaves the site', () => {
    for (const bad of [
      undefined,
      null,
      ['/a'],
      '',
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      '\\\\evil.example',
      '/\t/evil.example/login',
      '/\n/evil.example',
      '/\r/evil.example',
      '/%09/evil.example'.replace('%09', '\t'),
      '/\u0000/evil.example',
      'javascript:alert(1)',
      ' /evil',
    ]) {
      expect(safeNext(bad as string), String(bad)).toBeNull();
    }
  });

  it('rejects over-long values', () => {
    expect(safeNext('/' + 'a'.repeat(600))).toBeNull();
  });
});
