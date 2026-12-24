import {
  AuthResultSchema,
  ChangePasswordRequestSchema,
  CreateUserRequestSchema,
  DisableMfaRequestSchema,
  LoginRequestSchema,
  MfaVerifyRequestSchema,
  PasswordResetConfirmSchema,
  PasswordResetRequestSchema,
  RecoveryCodesSchema,
  SessionInfoSchema,
  SetupRequestSchema,
  SetupStatusSchema,
  TotpCodeSchema,
  TotpEnrollmentSchema,
  UserSchema,
  type AuthResult,
} from '@keepbox/contracts';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { requestMeta, requireAuth, type registerAuth } from '../../auth.ts';
import { notFound } from '../../http-error.ts';
import type { IdentityService, IssuedSession } from './service.ts';
import type { SsoService } from './sso.ts';
import type { DirectoryService } from './directory.ts';

type Cookies = ReturnType<typeof registerAuth>;
type Session = IssuedSession['session'];
type User = IssuedSession['user'];

const userDto = (u: User) => ({
  id: u.id,
  email: u.email,
  displayName: u.displayName,
  isAdmin: u.isAdmin,
  mfaEnabled: u.mfaEnabled,
  mustChangePassword: u.mustChangePassword,
});

const sessionDto = (s: Session, currentId?: string) => ({
  id: s.id,
  aal: s.aal,
  createdAt: s.createdAt.toISOString(),
  lastSeenAt: s.lastSeenAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
  userAgent: s.userAgent,
  ip: s.ip,
  current: s.id === (currentId ?? s.id),
  kind: s.kind,
  clientName: s.clientName,
});

const authResult = (issued: IssuedSession): AuthResult => ({
  status: issued.session.aal === 0 ? 'mfa_required' : 'authenticated',
  token: issued.token,
  user: userDto(issued.user),
  session: sessionDto(issued.session),
});

/** Strict per-IP limits on credential endpoints, on top of per-account lockout. */
const credentialLimit = { max: 10, timeWindow: '1 minute' };

export function identityRoutes(
  identity: IdentityService,
  cookies: Cookies,
  sso?: SsoService,
  directories?: DirectoryService,
) {
  return (instance: FastifyInstance) => {
    const app = instance.withTypeProvider<ZodTypeProvider>();
    const tags = ['auth'];

    const respond = (reply: Parameters<Cookies['setSessionCookie']>[0], issued: IssuedSession) => {
      cookies.setSessionCookie(reply, issued);
      return authResult(issued);
    };

    // ---- first-run setup -------------------------------------------------
    app.get(
      '/setup',
      { config: { auth: 'public' }, schema: { tags, response: { 200: SetupStatusSchema } } },
      async () => ({ needsSetup: await identity.needsSetup() }),
    );

    app.post(
      '/setup',
      {
        config: { auth: 'public', rateLimit: credentialLimit },
        schema: {
          tags,
          summary: 'Create the first administrator',
          body: SetupRequestSchema,
          response: { 201: AuthResultSchema },
        },
      },
      async (request, reply) => {
        const issued = await identity.setup(request.body, requestMeta(request));
        return reply.code(201).send(respond(reply, issued));
      },
    );

    // ---- sign-in / sign-out ------------------------------------------------
    app.post(
      '/auth/login',
      {
        config: { auth: 'public', rateLimit: credentialLimit },
        schema: { tags, body: LoginRequestSchema, response: { 200: AuthResultSchema } },
      },
      async (request, reply) => {
        const meta = requestMeta(request);
        try {
          return respond(
            reply,
            await identity.login(request.body.email, request.body.password, meta),
          );
        } catch (err) {
          // Not a Keepbox password: try the directories (LDAP / Active Directory, CLOUD-16).
          if (!directories || (err as { statusCode?: number }).statusCode !== 401) throw err;
          const issued = await directories.login(request.body.email, request.body.password, meta);
          if (!issued) throw err;
          return respond(reply, issued);
        }
      },
    );

    app.post(
      '/auth/mfa/verify',
      {
        config: { auth: 'mfa-pending', rateLimit: credentialLimit },
        schema: {
          tags,
          summary: 'Complete sign-in with a code or recovery code',
          body: MfaVerifyRequestSchema,
          response: { 200: AuthResultSchema },
        },
      },
      async (request, reply) => {
        const issued = await identity.verifyMfa(
          requireAuth(request),
          request.body,
          requestMeta(request),
        );
        return respond(reply, issued);
      },
    );

    app.post(
      '/auth/logout',
      { config: { auth: 'public' }, schema: { tags } },
      async (request, reply) => {
        // Signed in through a provider: sign out there too (CLOUD-15).
        const redirect = request.auth && sso ? await sso.endSessionUrl(request.auth.session) : null;
        if (request.auth) await identity.logout(request.auth.session.id);
        cookies.clearSessionCookie(reply);
        if (redirect) return reply.code(200).send({ redirect });
        return reply.code(204).send();
      },
    );

    app.get(
      '/auth/session',
      {
        config: { auth: 'user', allowPendingPasswordChange: true },
        schema: {
          tags,
          response: { 200: z.object({ user: UserSchema, session: SessionInfoSchema }) },
        },
      },
      (request) => {
        const { user, session } = requireAuth(request);
        return { user: userDto(user), session: sessionDto(session) };
      },
    );

    // ---- session management ----------------------------------------------
    app.get(
      '/auth/sessions',
      { config: { auth: 'user' }, schema: { tags, response: { 200: z.array(SessionInfoSchema) } } },
      async (request) => {
        const { user, session } = requireAuth(request);
        return (await identity.listSessions(user.id)).map((s) => sessionDto(s, session.id));
      },
    );

    app.delete(
      '/auth/sessions/:id',
      { config: { auth: 'user' }, schema: { tags, params: z.object({ id: z.uuid() }) } },
      async (request, reply) => {
        const { user } = requireAuth(request);
        if (!(await identity.revokeSession(user.id, request.params.id))) throw notFound();
        return reply.code(204).send();
      },
    );

    app.post(
      '/auth/sessions/revoke-others',
      {
        config: { auth: 'user' },
        schema: { tags, response: { 200: z.object({ revoked: z.number() }) } },
      },
      async (request) => {
        const { user, session } = requireAuth(request);
        return { revoked: await identity.revokeOtherSessions(user.id, session.id) };
      },
    );

    // ---- passwords ---------------------------------------------------------
    app.post(
      '/auth/password',
      {
        config: { auth: 'user', rateLimit: credentialLimit, allowPendingPasswordChange: true },
        schema: {
          tags,
          summary: 'Change password (signs out other sessions)',
          body: ChangePasswordRequestSchema,
          response: { 200: AuthResultSchema },
        },
      },
      async (request, reply) => {
        const issued = await identity.changePassword(
          requireAuth(request),
          request.body.currentPassword,
          request.body.newPassword,
          requestMeta(request),
        );
        return respond(reply, issued);
      },
    );

    app.post(
      '/auth/password-reset/request',
      {
        config: { auth: 'public', rateLimit: { max: 5, timeWindow: '15 minutes' } },
        schema: { tags, body: PasswordResetRequestSchema },
      },
      async (request, reply) => {
        await identity.requestPasswordReset(request.body.email, requestMeta(request));
        return reply.code(202).send();
      },
    );

    app.post(
      '/auth/password-reset/confirm',
      {
        config: { auth: 'public', rateLimit: credentialLimit },
        schema: { tags, body: PasswordResetConfirmSchema },
      },
      async (request, reply) => {
        await identity.confirmPasswordReset(request.body.token, request.body.newPassword);
        return reply.code(204).send();
      },
    );

    // ---- two-step verification --------------------------------------------
    app.post(
      '/auth/mfa/totp',
      {
        config: { auth: 'user' },
        schema: {
          tags,
          summary: 'Start authenticator-app enrollment',
          response: { 200: TotpEnrollmentSchema },
        },
      },
      (request) => identity.enrollTotp(requireAuth(request)),
    );

    app.post(
      '/auth/mfa/totp/activate',
      {
        config: { auth: 'user', rateLimit: credentialLimit },
        schema: {
          tags,
          body: TotpCodeSchema,
          response: { 200: AuthResultSchema.extend(RecoveryCodesSchema.shape) },
        },
      },
      async (request, reply) => {
        const issued = await identity.activateTotp(
          requireAuth(request),
          request.body.code,
          requestMeta(request),
        );
        return { ...respond(reply, issued), recoveryCodes: issued.recoveryCodes };
      },
    );

    app.delete(
      '/auth/mfa',
      {
        config: { auth: 'user', rateLimit: credentialLimit },
        schema: { tags, body: DisableMfaRequestSchema, response: { 200: AuthResultSchema } },
      },
      async (request, reply) => {
        const issued = await identity.disableMfa(
          requireAuth(request),
          request.body.password,
          requestMeta(request),
        );
        return respond(reply, issued);
      },
    );

    // ---- administration ----------------------------------------------------
    app.post(
      '/admin/users',
      {
        config: { auth: 'admin' },
        schema: {
          tags: ['admin'],
          body: CreateUserRequestSchema,
          response: {
            201: UserSchema.extend({
              /** Only when one was generated; shown once and never stored in the clear. */
              temporaryPassword: z.string().nullable(),
              /** An invitation email went out instead. */
              invited: z.boolean(),
            }),
          },
        },
      },
      async (request, reply) => {
        const actor = requireAuth(request).user;
        const { user, temporaryPassword, invited } = await identity.createUser(request.body, {
          actorId: actor.id,
          actorName: actor.displayName,
          ip: requestMeta(request).ip,
        });
        return reply.code(201).send({ ...userDto(user), temporaryPassword, invited });
      },
    );
  };
}
