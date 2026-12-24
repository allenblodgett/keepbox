import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { forbidden, unauthorized } from './http-error.ts';
import { requiredScope, scopesAllow } from './scopes.ts';
import type { Authenticated, IdentityService, IssuedSession } from './modules/identity/service.ts';

/**
 * Every route must declare who may call it (ADR-0008: fail closed):
 * - `public`      anyone
 * - `mfa-pending` a session that passed the password step and still owes MFA
 * - `user`        a fully signed-in user
 * - `admin`       a fully signed-in administrator
 */
export type RouteAuth = 'public' | 'mfa-pending' | 'user' | 'admin';

declare module 'fastify' {
  interface FastifyContextConfig {
    auth?: RouteAuth;
    /**
     * Reachable while the user still has to replace a temporary password
     * (CLOUD-42). Everything else answers 403 until they do.
     */
    allowPendingPasswordChange?: boolean;
    /** Public endpoints other sites' apps may call (OAuth token/registration, CLOUD-56): no cookies, so no CSRF. */
    crossOrigin?: boolean;
  }
  interface FastifyRequest {
    auth: (Authenticated & { via: 'cookie' | 'bearer' }) | null;
  }
}

/** Marks the MCP server's in-process API calls (CLOUD-54); never leaves this process. */
export const INTERNAL_CALL_SECRET = randomBytes(32).toString('hex');

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface AuthOptions {
  identity: IdentityService;
  publicUrl: string;
}

export function sessionCookieName(publicUrl: string) {
  // `__Host-` binds the cookie to this exact origin over HTTPS (no Domain, Path=/).
  return new URL(publicUrl).protocol === 'https:' ? '__Host-cloud_session' : 'cloud_session';
}

export function registerAuth(app: FastifyInstance, { identity, publicUrl }: AuthOptions) {
  const allowedOrigin = new URL(publicUrl).origin;
  const cookieName = sessionCookieName(publicUrl);
  const secure = new URL(publicUrl).protocol === 'https:';

  app.decorateRequest('auth', null);

  app.addHook('onRoute', (route) => {
    if (!route.config?.auth) {
      throw new Error(
        `Route ${String(route.method)} ${route.url} has no auth declaration; add config.auth`,
      );
    }
    // Document who may call it: sessions, or tokens with this scope (CLOUD-52).
    const auth = route.config.auth;
    if (route.schema && (auth === 'user' || auth === 'admin')) {
      const method = Array.isArray(route.method) ? route.method[0]! : route.method;
      const scope = requiredScope(method, route.url);
      Object.assign(route.schema, {
        security: [{ session: [] }, { bearer: [] }],
        'x-token-scope': scope ?? 'none (people only)',
      });
    }
  });

  app.addHook('onRequest', async (request) => {
    const auth = route(request);
    if (!auth) return; // 404s etc. fall through to the not-found handler.

    // CSRF: browsers always send Origin on cross-site unsafe requests. Refuse
    // any that don't come from this installation's own origin. Cookie-
    // authenticated writes must carry Origin; native clients use Bearer tokens.
    const origin = request.headers.origin;
    const bearer = /^Bearer (.+)$/i.exec(request.headers.authorization ?? '')?.[1];
    const cookie = request.cookies[cookieName];
    if (UNSAFE_METHODS.has(request.method) && !request.routeOptions.config?.crossOrigin) {
      // Bearer tokens aren't sent automatically, so they can't be forged
      // cross-site: extensions and browser apps on other origins use them (CLOUD-55).
      if (origin !== undefined && origin !== allowedOrigin && !bearer)
        throw forbidden('Cross-site request refused');
      if (!bearer && cookie && origin === undefined) throw forbidden('Cross-site request refused');
    }

    const token = bearer ?? cookie;
    if (token) {
      const resolved = await identity.authenticate(token);
      if (resolved) request.auth = { ...resolved, via: bearer ? 'bearer' : 'cookie' };
    }

    if (auth === 'public') return;
    if (!request.auth) throw unauthorized();
    const { session, user } = request.auth;
    if (auth === 'mfa-pending') {
      if (session.aal !== 0) throw unauthorized('No sign-in is waiting for verification');
      return;
    }
    if (session.aal < 1) throw unauthorized('Two-step verification required');
    if (user.mustChangePassword && !request.routeOptions.config?.allowPendingPasswordChange) {
      throw forbidden('Choose a new password to continue');
    }
    if (auth === 'admin' && !user.isAdmin) throw forbidden('Administrators only');
    // Apps signed in through the browser (CLOUD-39) are for files and photos. Approving
    // one is a single click, so it must not hand over administration too: that needs a
    // browser sign-in (or a token with the admin scope).
    if (auth === 'admin' && session.kind === 'app')
      throw forbidden('Sign in to Keepbox in a browser to use administration');
    // OAuth tokens issued for the MCP server (RFC 8707) only work there (CLOUD-56):
    // the MCP server's own in-process calls carry a secret only this process knows.
    if (session.resource && request.headers['x-cloud-internal'] !== INTERNAL_CALL_SECRET)
      throw forbidden('This token was issued for another resource');
    // Access tokens only reach what their scopes allow (CLOUD-52).
    if (session.scopes) {
      const needed = requiredScope(request.method, request.routeOptions.url ?? '');
      if (!scopesAllow(session.scopes, needed)) {
        throw forbidden(
          needed === null
            ? 'Access tokens can’t be used for this'
            : `This access token needs the “${needed}” scope`,
        );
      }
    }
  });

  function route(request: FastifyRequest): RouteAuth | undefined {
    return request.routeOptions.config?.auth;
  }

  return {
    /** Sets (or clears) the browser session cookie to match an issued session. */
    setSessionCookie(reply: FastifyReply, issued: IssuedSession) {
      void reply.setCookie(cookieName, issued.token, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/',
        expires: issued.session.expiresAt,
      });
    },
    clearSessionCookie(reply: FastifyReply) {
      void reply.clearCookie(cookieName, { path: '/', secure, httpOnly: true, sameSite: 'lax' });
    },
  };
}

/** The authenticated caller, for routes declared `user`/`admin`/`mfa-pending`. */
export function requireAuth(request: FastifyRequest) {
  if (!request.auth) throw unauthorized();
  return request.auth;
}

export const requestMeta = (request: FastifyRequest) => ({
  ip: request.ip ?? null,
  userAgent: request.headers['user-agent'] ?? null,
});

/**
 * CORS for /api/v1 (CLOUD-55): any origin may call it with a Bearer token.
 * Never with credentials, so browsers don't expose cookie-authenticated
 * responses to other sites.
 */
export function registerCors(app: FastifyInstance) {
  const headers = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, if-match, if-none-match',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-expose-headers': 'content-disposition, etag, location, www-authenticate',
    'access-control-max-age': '600',
  };
  app.addHook('onSend', async (request, reply) => {
    if (request.headers.origin && request.url.startsWith('/api/v1/'))
      for (const [k, v] of Object.entries(headers))
        if (!reply.hasHeader(k)) void reply.header(k, v);
  });
  app.options(
    '/api/v1/*',
    { config: { auth: 'public' }, schema: { hide: true } },
    (_request, reply) => reply.headers(headers).code(204).send(),
  );
}
