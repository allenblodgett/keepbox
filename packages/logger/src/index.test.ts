import { describe, expect, it } from 'vitest';
import { redactUrl, requestForLog } from './index.ts';

describe('requestForLog', () => {
  it('keeps playback-link tickets out of request logs', () => {
    expect(requestForLog({ method: 'GET', url: '/api/v1/play/SECRET.mac/clip.mp4' })).toMatchObject(
      {
        method: 'GET',
        url: '/api/v1/play/[redacted]/clip.mp4',
      },
    );
    expect(requestForLog({ method: 'GET', url: '/api/v1/files' }).url).toBe('/api/v1/files');
  });
});

describe('redactUrl', () => {
  it('hides share-link tokens in their paths', () => {
    expect(redactUrl('/api/v1/public/links/AbC123_secret-token/items?folder=x')).toBe(
      '/api/v1/public/links/[redacted]/items?folder=x',
    );
    expect(redactUrl('/api/v1/public/links/AbC123_secret-token')).toBe(
      '/api/v1/public/links/[redacted]',
    );
  });

  it('hides WOPI access tokens and single sign-on codes in the query', () => {
    expect(redactUrl('/api/v1/wopi/files/123?access_token=eyJsecret&x=1')).toBe(
      '/api/v1/wopi/files/123?access_token=[redacted]&x=1',
    );
    expect(redactUrl('/api/v1/auth/sso/corp/callback?code=abc&state=def&iss=https%3A%2F%2Fidp')).toBe(
      '/api/v1/auth/sso/corp/callback?code=[redacted]&state=[redacted]&iss=https%3A%2F%2Fidp',
    );
    // Encoded or differently cased names don't slip through.
    expect(redactUrl('/x?ACCESS_TOKEN=a&acc%65ss_token=b')).toBe(
      '/x?ACCESS_TOKEN=[redacted]&acc%65ss_token=[redacted]',
    );
  });

  it('leaves ordinary URLs alone', () => {
    expect(redactUrl('/api/v1/files?parent=abc&sort=name')).toBe(
      '/api/v1/files?parent=abc&sort=name',
    );
    expect(requestForLog({ url: '/api/v1/public/links/tok/archive' }).url).toBe(
      '/api/v1/public/links/[redacted]/archive',
    );
  });
});
