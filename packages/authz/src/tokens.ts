import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import type { Role, Tx } from '@keepbox/db';
import { sql } from 'drizzle-orm';
import { authorize } from './engine.ts';
import type { Action, ResourceRef } from './matrix.ts';

/**
 * Short-lived, single-resource capability tokens for places a session cookie
 * can't go or shouldn't be trusted alone (ADR-0015):
 *
 * - previews and media URLs (`<img src=…?t=…>`), including from worker-served
 *   endpoints
 * - realtime collaboration sockets, which verify the token on connect and
 *   re-check on `authz.access.changed`
 *
 * A token is minted only after a full authorization check. It names one
 * resource, one action and the role at minting time, and expires within
 * minutes, so a revoked user loses access by the next mint at the latest.
 */
export interface ResourceClaims {
  sub: string;
  rt: ResourceRef['type'];
  rid: string;
  act: Action;
  role: Role;
  exp: number;
}

const DEFAULT_TTL_SECONDS = 5 * 60;
const MAX_TTL_SECONDS = 60 * 60;

export class ResourceTokens {
  readonly #key: Buffer;

  constructor(appSecret: string) {
    this.#key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(appSecret, 'utf8'),
        Buffer.alloc(0),
        'cloud:resource-token:v1',
        32,
      ),
    );
  }

  async mint(
    tx: Tx,
    action: Action,
    resource: ResourceRef,
    ttlSeconds = DEFAULT_TTL_SECONDS,
  ): Promise<{ token: string; claims: ResourceClaims }> {
    const role = await authorize(tx, action, resource);
    const [row] = await tx.execute<{ id: string }>(sql`select authz.current_principal() as id`);
    const claims: ResourceClaims = {
      sub: row!.id,
      rt: resource.type,
      rid: resource.id,
      act: action,
      role,
      exp: Math.floor(Date.now() / 1000) + Math.min(ttlSeconds, MAX_TTL_SECONDS),
    };
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return { token: `v1.${body}.${this.#sign(body)}`, claims };
  }

  /**
   * Returns the claims if the token is authentic, unexpired and for the
   * expected resource and action; otherwise null.
   */
  verify(
    token: string,
    expected: { resource: ResourceRef; action: Action },
  ): ResourceClaims | null {
    const [v, body, sig] = token.split('.');
    if (v !== 'v1' || !body || !sig) return null;
    const good = Buffer.from(this.#sign(body));
    const given = Buffer.from(sig);
    if (good.length !== given.length || !timingSafeEqual(good, given)) return null;
    let claims: ResourceClaims;
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ResourceClaims;
    } catch {
      return null;
    }
    if (claims.exp <= Math.floor(Date.now() / 1000)) return null;
    if (claims.rt !== expected.resource.type || claims.rid !== expected.resource.id) return null;
    if (claims.act !== expected.action) return null;
    return claims;
  }

  #sign(body: string) {
    return createHmac('sha256', this.#key).update(`v1.${body}`).digest('base64url');
  }
}
