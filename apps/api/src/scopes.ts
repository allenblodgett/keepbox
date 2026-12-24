import type { Scope } from '@keepbox/contracts';

/**
 * The scope each route needs from an access token (CLOUD-52, ADR-0035). One
 * table for the whole API, by path, so it can be reviewed at a glance. Fail
 * closed: a route that matches nothing here can't be used with a token at all.
 *
 * - `null`: never with a token (account security, admin-only flows that
 *   must be a person).
 * - `'any'`: any token (who am I, realtime, presence, status).
 * - a scope, or `[read, write]` for GET/HEAD vs other methods.
 */
type Need = Scope | 'any' | null | readonly [Scope, Scope];

const RULES: [RegExp, Need][] = [
  // Who the token belongs to.
  [/^\/auth\/session$/, 'any'],
  // Everything else about the account itself: people only.
  [/^\/auth\//, null],
  [/^\/admin\//, 'admin'],
  [/^\/(files|folders|uploads)(\/|$)/, ['files:read', 'files:write']],
  // A space's pages are its content, as its files are (CLOUD-65).
  [/^\/pages(\/|$)/, ['files:read', 'files:write']],
  [/^\/office\//, ['files:read', 'files:write']],
  [/^\/spaces(\/|$)/, ['files:read', 'sharing']],
  [/^\/media\//, ['photos:read', 'photos:write']],
  [/^\/(sharing|access)(\/|$)/, ['sharing', 'sharing']],
  [/^\/(groups|directory)(\/|$)/, ['sharing', 'sharing']],
  [/^\/tokens$/, ['files:read', 'files:read']],
  [/^\/comments\//, ['comments:read', 'comments:write']],
  [/^\/activity(\/|$)/, 'activity:read'],
  [/^\/notifications(\/|$)/, ['notifications', 'notifications']],
  [/^\/webhooks(\/|$)/, ['webhooks', 'webhooks']],
  [/^\/(realtime|presence|status)(\/|$)/, 'any'],
];

const READ = new Set(['GET', 'HEAD', 'OPTIONS']);

/** What a request needs: a scope, 'any', or null (not available to tokens). */
export function requiredScope(method: string, url: string): Scope | 'any' | null {
  const path = url.replace(/^\/api\/v1/, '');
  for (const [re, need] of RULES) {
    if (!re.test(path)) continue;
    if (need === null || typeof need === 'string') return need;
    return (READ.has(method) ? need[0] : need[1]) ?? null;
  }
  return null;
}

/** Whether a token's scopes cover what's needed (`:write` includes `:read`). */
export function scopesAllow(granted: readonly string[], needed: Scope | 'any' | null): boolean {
  if (needed === null) return false;
  if (needed === 'any') return true;
  if (granted.includes(needed)) return true;
  return needed.endsWith(':read') && granted.includes(needed.replace(/:read$/, ':write'));
}
