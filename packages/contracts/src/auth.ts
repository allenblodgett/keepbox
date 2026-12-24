import { z } from 'zod';

/** Local-account and session contracts (CLOUD-14). */

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 256;

export const EmailSchema = z.email().max(320);
export const PasswordSchema = z.string().min(PASSWORD_MIN).max(PASSWORD_MAX);

export const UserSchema = z
  .object({
    id: z.uuid(),
    email: z.string(),
    displayName: z.string(),
    isAdmin: z.boolean(),
    mfaEnabled: z.boolean(),
    /** An administrator issued a temporary password; only changing it is allowed until then. */
    mustChangePassword: z.boolean(),
  })
  .meta({ id: 'User' });
export type User = z.infer<typeof UserSchema>;

export const SessionInfoSchema = z
  .object({
    id: z.uuid(),
    /** 0 = MFA still required, 1 = password, 2 = password + second factor. */
    aal: z.number().int().min(0).max(2),
    createdAt: z.iso.datetime(),
    lastSeenAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    userAgent: z.string().nullable(),
    ip: z.string().nullable(),
    current: z.boolean(),
    /** A browser, or a desktop/mobile app that signed in through the browser (CLOUD-39). */
    kind: z.enum(['browser', 'app', 'token', 'oauth']).default('browser'),
    /** The app's name, as approved. */
    clientName: z.string().nullable().default(null),
  })
  .meta({ id: 'SessionInfo' });

/**
 * Returned after any successful credential step. Browser clients get the token
 * as an HttpOnly cookie; native clients use `token` as a Bearer token and key
 * it by server instance (ADR-0002, CLOUD-39).
 */
export const AuthResultSchema = z
  .object({
    status: z.enum(['authenticated', 'mfa_required']),
    token: z.string(),
    user: UserSchema,
    session: SessionInfoSchema,
  })
  .meta({ id: 'AuthResult' });
export type AuthResult = z.infer<typeof AuthResultSchema>;

export const SetupRequestSchema = z.object({
  email: EmailSchema,
  displayName: z.string().trim().min(1).max(100),
  password: PasswordSchema,
  /** The one-time setup token from the server's log (or its SETUP_TOKEN setting). */
  setupToken: z.string().trim().max(200).optional(),
});

export const SetupStatusSchema = z.object({ needsSetup: z.boolean() }).meta({ id: 'SetupStatus' });

export const LoginRequestSchema = z.object({
  /** An email address, or a directory sign-in name such as "jdoe" (CLOUD-16). */
  email: z.string().trim().min(1).max(254),
  password: z.string().min(1).max(PASSWORD_MAX),
});

export const ChangePasswordRequestSchema = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX),
  newPassword: PasswordSchema,
});

export const PasswordResetRequestSchema = z.object({ email: EmailSchema });
export const PasswordResetConfirmSchema = z.object({
  token: z.string().min(20).max(200),
  newPassword: PasswordSchema,
});

export const CreateUserRequestSchema = z.object({
  email: EmailSchema,
  displayName: z.string().trim().min(1).max(100),
  /** Omit to have a temporary password generated (returned once). */
  password: PasswordSchema.optional(),
  isAdmin: z.boolean().default(false),
  /** Make the person choose their own password at first sign-in (default when generated). */
  mustChangePassword: z.boolean().optional(),
  /** Email an invitation link instead of a password (needs Admin → Email). */
  invite: z.boolean().optional(),
});

export const TotpEnrollmentSchema = z
  .object({
    /** Base32 secret, for manual entry. */
    secret: z.string(),
    /** otpauth:// URI, for QR codes. */
    uri: z.string(),
  })
  .meta({ id: 'TotpEnrollment' });

export const TotpCodeSchema = z.object({ code: z.string().regex(/^\d{6}$/) });

export const MfaVerifyRequestSchema = z.union([
  z.object({ code: z.string().regex(/^\d{6}$/) }),
  z.object({ recoveryCode: z.string().min(8).max(32) }),
]);

export const RecoveryCodesSchema = z
  .object({ recoveryCodes: z.array(z.string()) })
  .meta({ id: 'RecoveryCodes' });

export const DisableMfaRequestSchema = z.object({ password: z.string().min(1).max(PASSWORD_MAX) });
