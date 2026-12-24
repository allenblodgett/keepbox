import { GROUP_SYNC_MODES } from '@keepbox/db';
import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth, type registerAuth } from '../../auth.ts';
import { HttpError } from '../../http-error.ts';
import { safeReturnTo, SsoError, type ProviderRow, type SsoService } from './sso.ts';

type Cookies = ReturnType<typeof registerAuth>;

/**
 * Ties a sign-in to the browser that started it (OIDC: state bound to the user
 * agent). Without it, someone could finish their own sign-in in another
 * person's browser (login CSRF) or link their provider account to someone
 * else's. The cookie only goes to the single sign-on routes and lasts as long
 * as a pending sign-in does. A few at once, for sign-ins started in two tabs.
 */
const BINDING_PATH = '/api/v1/auth/sso/';
const BINDING_TTL_SECONDS = 10 * 60;
const BINDING_MAX = 3;
const digest = (s: string) => createHash('sha256').update(s).digest();

export function ssoBindingCookieName(publicUrl: string) {
  return new URL(publicUrl).protocol === 'https:' ? '__Secure-keepbox_sso' : 'keepbox_sso';
}

function bindingCookie(publicUrl: string) {
  const name = ssoBindingCookieName(publicUrl);
  const options = {
    httpOnly: true,
    secure: new URL(publicUrl).protocol === 'https:',
    sameSite: 'lax' as const,
    path: BINDING_PATH,
  };
  const read = (request: FastifyRequest) =>
    (request.cookies[name] ?? '').split('.').filter((s) => /^[A-Za-z0-9_-]{16,128}$/.test(s));
  const write = (reply: FastifyReply, states: string[]) => {
    if (states.length)
      void reply.setCookie(name, states.join('.'), { ...options, maxAge: BINDING_TTL_SECONDS });
    else void reply.clearCookie(name, options);
  };
  return {
    /** Remembers a state this browser started. */
    bind(request: FastifyRequest, reply: FastifyReply, authUrl: URL) {
      const state = authUrl.searchParams.get('state');
      if (!state) return;
      write(reply, [state, ...read(request).filter((s) => s !== state)].slice(0, BINDING_MAX));
    },
    /** Whether this browser started the sign-in with this state; forgets it either way. */
    take(request: FastifyRequest, reply: FastifyReply, state: string | null) {
      const held = read(request);
      if (!state) return false;
      const want = digest(state);
      let match = false;
      for (const s of held) if (timingSafeEqual(digest(s), want)) match = true;
      write(
        reply,
        held.filter((s) => s !== state),
      );
      return match;
    },
  };
}

const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/);
const ProviderBody = z.object({
  slug: Slug,
  name: z.string().trim().min(1).max(60),
  issuer: z.string().trim().min(1).max(500),
  clientId: z.string().trim().min(1).max(300),
  /** Omit to keep the stored secret; empty or null removes it (public clients). */
  clientSecret: z.string().max(1000).nullable().optional(),
  scopes: z.string().max(300).default('openid email profile'),
  enabled: z.boolean().default(true),
  autoCreate: z.boolean().default(true),
  trustEmail: z.boolean().default(false),
  selectAccount: z.boolean().default(false),
  allowedDomains: z.array(z.string().max(253)).max(50).default([]),
  linkByEmail: z.boolean().default(false),
  groupsClaim: z.string().max(100).default('groups'),
  groupSync: z.enum(GROUP_SYNC_MODES).default('off'),
  adminGroup: z.string().max(200).nullable().default(null),
  endSession: z.boolean().default(true),
});
const ProviderDto = ProviderBody.omit({ clientSecret: true }).extend({
  id: z.uuid(),
  hasSecret: z.boolean(),
  redirectUri: z.string(),
  lastCheckAt: z.iso.datetime().nullable(),
  lastCheckError: z.string().nullable(),
});
const Identity = z.object({
  id: z.uuid(),
  providerName: z.string(),
  providerSlug: z.string(),
  email: z.string().nullable(),
  createdAt: z.iso.datetime(),
  lastSignInAt: z.iso.datetime().nullable(),
});

const identityDto = (i: Awaited<ReturnType<SsoService['identitiesOf']>>[number]) => ({
  id: i.id,
  providerName: i.providerName,
  providerSlug: i.providerSlug,
  email: i.email,
  createdAt: i.createdAt.toISOString(),
  lastSignInAt: i.lastSignInAt?.toISOString() ?? null,
});

/** Single sign-on (CLOUD-15): the sign-in flow, connected accounts, and provider settings. */
export function ssoRoutes(sso: SsoService, cookies: Cookies, publicUrl: string) {
  const dto = (p: ProviderRow) => ({
    id: p.id,
    slug: p.slug,
    name: p.name,
    issuer: p.issuer,
    clientId: p.clientId,
    hasSecret: p.clientSecret !== null,
    scopes: p.scopes,
    enabled: p.enabled,
    autoCreate: p.autoCreate,
    trustEmail: p.trustEmail,
    selectAccount: p.selectAccount,
    allowedDomains: p.allowedDomains,
    linkByEmail: p.linkByEmail,
    groupsClaim: p.groupsClaim,
    groupSync: p.groupSync,
    adminGroup: p.adminGroup,
    endSession: p.endSession,
    redirectUri: sso.redirectUri(p.slug),
    lastCheckAt: p.lastCheckAt?.toISOString() ?? null,
    lastCheckError: p.lastCheckError,
  });
  const site = (path: string) => new URL(path, publicUrl).toString();
  const binding = bindingCookie(publicUrl);

  return (instance: FastifyInstance, _options: unknown, done: () => void) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const tags = ['auth'];
    const pub = {
      config: { auth: 'public' as const, rateLimit: { max: 30, timeWindow: '1 minute' } },
    };

    app.get(
      '/auth/sso/providers',
      {
        config: { auth: 'public' },
        schema: {
          tags,
          summary: 'Identity providers people can sign in with',
          response: { 200: z.array(z.object({ slug: z.string(), name: z.string() })) },
        },
      },
      () => sso.enabledProviders(),
    );

    app.get(
      '/auth/sso/:slug/start',
      {
        ...pub,
        schema: {
          tags,
          summary: 'Begin signing in with a provider (redirects there)',
          params: z.object({ slug: Slug }),
          querystring: z.object({ returnTo: z.string().max(500).optional() }),
        },
      },
      async (request, reply) => {
        try {
          const url = await sso.start(request.params.slug, { returnTo: request.query.returnTo });
          binding.bind(request, reply, url);
          return reply.redirect(url.toString(), 302);
        } catch (err) {
          if (err instanceof SsoError)
            return reply.redirect(site(`/sign-in?sso_error=${err.code}`), 302);
          throw err;
        }
      },
    );

    app.get(
      '/auth/sso/:slug/callback',
      {
        ...pub,
        schema: {
          tags,
          summary: 'Where the provider sends people back',
          params: z.object({ slug: Slug }),
        },
      },
      async (request, reply) => {
        const url = new URL(request.url, publicUrl);
        try {
          // Only the browser that started this sign-in may finish it.
          if (!binding.take(request, reply, url.searchParams.get('state')))
            throw new SsoError('expired');
          // Linking: only into the account that asked for it, still signed in here.
          const auth = request.auth;
          const signedIn =
            auth && auth.session.aal >= 1 && auth.via === 'cookie' ? auth.user.id : null;
          const result = await sso.callback(
            request.params.slug,
            url,
            requestMeta(request),
            signedIn,
          );
          if (result.session) cookies.setSessionCookie(reply, result.session);
          const back = result.linked
            ? `/account/security?linked=${encodeURIComponent(request.params.slug)}`
            : safeReturnTo(result.returnTo);
          return reply.redirect(site(back), 302);
        } catch (err) {
          if (err instanceof SsoError) {
            // So an administrator can see why someone couldn't sign in (no personal details).
            request.log.warn(
              { provider: request.params.slug, reason: err.code },
              'single sign-on refused',
            );
            const linking = err.code === 'already_linked';
            return reply.redirect(
              site(
                linking
                  ? `/account/security?sso_error=${err.code}`
                  : `/sign-in?sso_error=${err.code}${
                      err.returnTo && err.returnTo !== '/files'
                        ? `&next=${encodeURIComponent(err.returnTo)}`
                        : ''
                    }`,
              ),
              302,
            );
          }
          throw err;
        }
      },
    );

    // ---- your connected accounts ---------------------------------------------------
    app.post(
      '/auth/sso/:slug/link',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Connect a provider account to yours (returns where to sign in at the provider)',
          params: z.object({ slug: Slug }),
          response: { 200: z.object({ url: z.string() }) },
        },
      },
      async (request, reply) => {
        const { user } = requireAuth(request);
        try {
          const url = await sso.start(request.params.slug, {
            returnTo: '/account/security',
            linkUserId: user.id,
          });
          // The page navigates there itself, in this same browser.
          binding.bind(request, reply, url);
          return { url: url.toString() };
        } catch (err) {
          if (err instanceof SsoError) throw new HttpError(404, 'That provider isn’t available');
          throw err;
        }
      },
    );

    app.get(
      '/auth/identities',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Provider accounts connected to yours',
          response: { 200: z.object({ identities: z.array(Identity), hasPassword: z.boolean() }) },
        },
      },
      async (request) => {
        const { user } = requireAuth(request);
        return {
          identities: (await sso.identitiesOf(user.id)).map(identityDto),
          hasPassword: await sso.hasPassword(user.id),
        };
      },
    );

    app.delete(
      '/auth/identities/:id',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Disconnect a provider account',
          params: z.object({ id: z.uuid() }),
        },
      },
      async (request, reply) => {
        await sso.unlink(requireAuth(request).user.id, request.params.id, { selfService: true });
        return reply.code(204).send();
      },
    );

    // ---- administration -------------------------------------------------------------
    const admin = { config: { auth: 'admin' as const } };
    const atags = ['admin'];

    app.get(
      '/admin/sso/providers',
      { ...admin, schema: { tags: atags, response: { 200: z.array(ProviderDto) } } },
      async () => (await sso.providers()).map(dto),
    );

    app.post(
      '/admin/sso/providers',
      {
        ...admin,
        schema: {
          tags: atags,
          summary: 'Add an identity provider',
          body: ProviderBody,
          response: { 201: ProviderDto },
        },
      },
      async (request, reply) => {
        const row = await sso.save(null, request.body);
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'sso.provider.created',
          row.name,
          requestMeta(request).ip,
        );
        return reply.code(201).send(dto(row));
      },
    );

    app.put(
      '/admin/sso/providers/:id',
      {
        ...admin,
        schema: {
          tags: atags,
          params: z.object({ id: z.uuid() }),
          body: ProviderBody,
          response: { 200: ProviderDto },
        },
      },
      async (request) => {
        const row = await sso.save(request.params.id, request.body);
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'sso.provider.updated',
          row.name,
          requestMeta(request).ip,
        );
        return dto(row);
      },
    );

    app.post(
      '/admin/sso/providers/:id/check',
      {
        ...admin,
        schema: { tags: atags, params: z.object({ id: z.uuid() }), response: { 200: ProviderDto } },
      },
      async (request) => dto(await sso.check(request.params.id)),
    );

    app.delete(
      '/admin/sso/providers/:id',
      { ...admin, schema: { tags: atags, params: z.object({ id: z.uuid() }) } },
      async (request, reply) => {
        await sso.remove(request.params.id);
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'sso.provider.deleted',
          request.params.id,
          requestMeta(request).ip,
        );
        return reply.code(204).send();
      },
    );

    app.get(
      '/admin/users/:id/identities',
      {
        ...admin,
        schema: {
          tags: atags,
          params: z.object({ id: z.uuid() }),
          response: { 200: z.array(Identity) },
        },
      },
      async (request) => (await sso.identitiesOf(request.params.id)).map(identityDto),
    );

    app.delete(
      '/admin/users/:id/identities/:identityId',
      {
        ...admin,
        schema: { tags: atags, params: z.object({ id: z.uuid(), identityId: z.uuid() }) },
      },
      async (request, reply) => {
        await sso.unlink(request.params.id, request.params.identityId, { selfService: false });
        await sso.recordAdmin(
          requireAuth(request).user.id,
          'user.identity.unlinked',
          request.params.id,
          requestMeta(request).ip,
        );
        return reply.code(204).send();
      },
    );
    done();
  };
}
