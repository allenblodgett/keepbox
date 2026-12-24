import { describe, expect, it } from 'vitest';
import { contentTypeFor } from './mime.ts';

describe('contentTypeFor', () => {
  it('keeps a real type, and fills in a missing or generic one from the name', () => {
    expect(contentTypeFor('image/png', 'a.jpg')).toBe('image/png');
    expect(contentTypeFor('application/octet-stream', '001.JPG')).toBe('image/jpeg');
    expect(contentTypeFor(null, 'clip.mp4')).toBe('video/mp4');
    expect(contentTypeFor(undefined, 'Budget.xlsx')).toContain('spreadsheetml');
    expect(contentTypeFor('application/octet-stream', 'data.bin')).toBe('application/octet-stream');
    expect(contentTypeFor(null, 'README')).toBeNull();
  });
});
