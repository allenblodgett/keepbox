import { pino, type Logger, type LoggerOptions } from 'pino';

export type { Logger };

export interface CreateLoggerOptions {
  /** Process name, e.g. "api" or "worker". */
  service: string;
  level?: LoggerOptions['level'];
}

/**
 * Structured JSON logger. Every line carries `service`; request and job handlers
 * add `reqId`, `jobId` and `eventId` through child loggers (ADR-0006).
 */
/** Path segments that are capabilities: whoever has the URL has the access. */
const CAPABILITY_PATHS = [
  // Playback links: a 12-hour ticket.
  /(\/play\/)[^/?#]+/,
  // Share links (files, folders, albums): often long-lived.
  /(\/public\/links\/)[^/?#]+/,
];
/** Query parameters that carry bearer secrets (WOPI access tokens, OAuth/SSO codes and state). */
const SECRET_PARAMS = new Set([
  'access_token',
  'refresh_token',
  'id_token',
  'token',
  'code',
  'state',
  'ticket',
  'session_state',
  'client_secret',
  'code_verifier',
]);

/** A URL as logged: capability path segments and secret query values hidden. */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  let path = q === -1 ? url : url.slice(0, q);
  let query = q === -1 ? '' : url.slice(q + 1);
  for (const re of CAPABILITY_PATHS) path = path.replace(re, '$1[redacted]');
  if (query) {
    query = query
      .split('&')
      .map((pair) => {
        const eq = pair.indexOf('=');
        const raw = eq === -1 ? pair : pair.slice(0, eq);
        let name = raw;
        try {
          name = decodeURIComponent(raw.replace(/\+/g, ' '));
        } catch {
          // Malformed escapes: compare the raw name.
        }
        return SECRET_PARAMS.has(name.toLowerCase()) && eq !== -1 ? `${raw}=[redacted]` : pair;
      })
      .join('&');
    return `${path}?${query}`;
  }
  return path;
}

/**
 * A request as logged (with its user agent). Capability tokens in the URL
 * (playback tickets, share-link tokens, WOPI access tokens, single sign-on
 * codes) are hidden: anyone who can read the logs could otherwise use them.
 */
export function requestForLog(req: {
  method?: string;
  url?: string;
  host?: string;
  ip?: string;
  socket?: { remotePort?: number };
  headers?: Record<string, string | string[] | undefined>;
}) {
  return {
    method: req.method,
    url: typeof req.url === 'string' ? redactUrl(req.url) : req.url,
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
    // Which app or browser it was (to tell a runaway client from the rest).
    userAgent: req.headers?.['user-agent'],
  };
}

export function createLogger({ service, level = 'info' }: CreateLoggerOptions): Logger {
  return pino({
    level,
    base: { service },
    // Capability URLs (playback, share links, WOPI, SSO callbacks): keep their secrets out of logs.
    serializers: {
      req: requestForLog,
    },
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', '*.password', '*.token'],
      censor: '[redacted]',
    },
  });
}
