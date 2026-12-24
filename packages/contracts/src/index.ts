import { z } from 'zod';

/**
 * Shared API contracts (ADR-0009). These Zod schemas validate requests and
 * responses in the API, generate the OpenAPI document, and type client code.
 */

export const API_VERSIONS = ['v1'] as const;

/** RFC 9457 problem details. */
export const ProblemSchema = z
  .object({
    type: z.string().default('about:blank'),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    instance: z.string().optional(),
  })
  .meta({ id: 'Problem' });
export type Problem = z.infer<typeof ProblemSchema>;

export const HealthSchema = z.object({ status: z.literal('ok') }).meta({ id: 'Health' });

export const ReadinessSchema = z
  .object({
    status: z.enum(['ready', 'not_ready']),
    checks: z.record(z.string(), z.enum(['ok', 'failing'])),
  })
  .meta({ id: 'Readiness' });
export type Readiness = z.infer<typeof ReadinessSchema>;

/**
 * Served at `/.well-known/cloud-configuration`. Clients use it to discover an
 * installation and key all local state by `instanceId` (ADR-0002, CLOUD-39).
 */
export const DiscoverySchema = z
  .object({
    instanceId: z.uuid(),
    name: z.string(),
    publicUrl: z.url(),
    apiBaseUrl: z.url(),
    apiVersions: z.array(z.enum(API_VERSIONS)),
    serverVersion: z.string(),
    authMethods: z.array(z.enum(['local', 'oidc', 'saml', 'ldap'])),
    /** Identity providers offered on the sign-in page (CLOUD-15). */
    ssoProviders: z.array(z.object({ slug: z.string(), name: z.string() })).default([]),
    /**
     * Apps sign in through the browser (CLOUD-39): POST here with a name,
     * open the returned link, poll for the token.
     */
    clientLoginUrl: z.url().optional(),
    /** The realtime event stream (ADR-0026). */
    realtimeUrl: z.url().optional(),
    /** The MCP server for AI assistants (CLOUD-54). */
    mcpUrl: z.url().optional(),
  })
  .meta({ id: 'Discovery' });
export type Discovery = z.infer<typeof DiscoverySchema>;
export * from './auth.ts';
export * from './scopes.ts';
export * from './extensions.ts';
