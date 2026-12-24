import { createHash, randomBytes, randomInt } from 'node:crypto';
import { schema, withSystem, type Database } from '@keepbox/db';
import { openSecret, sealSecret } from '@keepbox/storage';
import { and, eq, lt } from 'drizzle-orm';
import { HttpError } from '../../http-error.ts';
import type { IdentityService, RequestMeta } from './service.ts';

const TTL_MS = 10 * 60_000;
const PURPOSE = 'client-login-token';
/** No look-alikes (0/O, 1/I/L). */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const sha256 = (s: string) => createHash('sha256').update(s).digest('base64url');

const shortCode = () =>
  Array.from(
    { length: 8 },
    (_, i) => (i === 4 ? '-' : '') + ALPHABET[randomInt(ALPHABET.length)],
  ).join('');

/**
 * After answering, the browser may go back to the app: only to an app's own
 * reverse-domain URL scheme (com.example.app:/…), never a web address, so this
 * can't become an open redirect. The token never travels in this URL.
 */
export function checkReturnUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HttpError(400, 'returnUrl isn’t a valid address');
  }
  const scheme = url.protocol.slice(0, -1);
  if (!/^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+$/.test(scheme) || raw.length > 300)
    throw new HttpError(
      400,
      'returnUrl must use the app’s own reverse-domain scheme, like com.example.app:/signed-in',
    );
}

export type PollResult =
  | { status: 'pending' }
  | { status: 'denied' | 'expired' }
  | { status: 'approved'; token: string; userId: string };

/**
 * Signing apps in through the browser (CLOUD-39, ADR-0033), like OAuth's
 * device flow: the app never sees a password, and whatever the person signs
 * in with (password, two-step, single sign-on, directory) works.
 */
export class ClientLoginService {
  readonly #db: Database;
  readonly #identity: IdentityService;
  readonly #appSecret: string;
  readonly #publicUrl: string;

  constructor(
    db: Database,
    identity: IdentityService,
    options: { appSecret: string; publicUrl: string },
  ) {
    this.#db = db;
    this.#identity = identity;
    this.#appSecret = options.appSecret;
    this.#publicUrl = options.publicUrl;
  }

  /** Called by the app: where to send the person, and what to poll with. */
  async start(clientName: string, meta: RequestMeta, returnUrl: string | null = null) {
    if (returnUrl !== null) checkReturnUrl(returnUrl);
    const pollToken = randomBytes(32).toString('base64url');
    const code = shortCode();
    const [row] = await withSystem(this.#db, async (tx) => {
      await tx.delete(schema.clientLogins).where(lt(schema.clientLogins.expiresAt, new Date()));
      return tx
        .insert(schema.clientLogins)
        .values({
          pollTokenHash: sha256(pollToken),
          code,
          clientName: clientName.trim().slice(0, 100),
          ip: meta.ip,
          returnUrl,
          expiresAt: new Date(Date.now() + TTL_MS),
        })
        .returning();
    });
    return {
      loginUrl: new URL(`/login/client?flow=${row!.id}`, this.#publicUrl).toString(),
      code,
      pollToken,
      pollUrl: new URL('/api/v1/auth/client-login/poll', this.#publicUrl).toString(),
      expiresAt: row!.expiresAt.toISOString(),
    };
  }

  /** For the approval page: what is asking. */
  async describe(id: string) {
    const row = await this.#live(id);
    return {
      clientName: row.clientName,
      code: row.code,
      ip: row.ip,
      expiresAt: row.expiresAt.toISOString(),
      returnUrl: row.returnUrl,
    };
  }

  /** The signed-in person approves (or denies) the app. */
  async decide(
    id: string,
    user: { id: string; email: string; displayName: string },
    approve: boolean,
    meta: RequestMeta & { aal: number; authenticatedAt: Date },
  ) {
    const userId = user.id;
    const row = await this.#live(id);
    if (row.status !== 'pending') throw new HttpError(409, 'This sign-in was already answered');
    if (!approve) {
      await withSystem(this.#db, (tx) =>
        tx
          .update(schema.clientLogins)
          .set({ status: 'denied', userId })
          .where(eq(schema.clientLogins.id, id)),
      );
      return;
    }
    const issued = await this.#identity.appSession(userId, row.clientName, meta);
    await withSystem(this.#db, async (tx) => {
      const updated = await tx
        .update(schema.clientLogins)
        .set({
          status: 'approved',
          userId,
          sealedToken: sealSecret(this.#appSecret, issued.token, PURPOSE),
        })
        .where(and(eq(schema.clientLogins.id, id), eq(schema.clientLogins.status, 'pending')))
        .returning({ id: schema.clientLogins.id });
      if (updated.length === 0) throw new HttpError(409, 'This sign-in was already answered');
      await tx.insert(schema.auditEvents).values({
        action: 'session.app.approved',
        actorUserId: userId,
        resourceType: 'identity.user',
        resourceId: userId,
        details: { clientName: row.clientName, requestIp: row.ip },
        ip: meta.ip,
      });
    });
    this.#identity.notifyAppApproved(user, {
      clientName: row.clientName,
      ip: row.ip,
      approvedFromIp: meta.ip,
    });
  }

  /** Called by the app until it gets an answer. The token is handed over once. */
  async poll(pollToken: string): Promise<PollResult> {
    return withSystem(this.#db, async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.clientLogins)
        .where(eq(schema.clientLogins.pollTokenHash, sha256(pollToken)))
        .for('update');
      if (!row || row.status === 'collected' || row.expiresAt.getTime() < Date.now())
        return { status: 'expired' };
      if (row.status === 'denied') return { status: 'denied' };
      if (row.status === 'pending' || !row.sealedToken || !row.userId) return { status: 'pending' };
      await tx
        .update(schema.clientLogins)
        .set({ status: 'collected', sealedToken: null })
        .where(eq(schema.clientLogins.id, row.id));
      return {
        status: 'approved',
        token: openSecret(this.#appSecret, row.sealedToken, PURPOSE),
        userId: row.userId,
      };
    });
  }

  async #live(id: string) {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.clientLogins).where(eq(schema.clientLogins.id, id)),
    );
    if (!row || row.expiresAt.getTime() < Date.now() || row.status === 'collected')
      throw new HttpError(404, 'This sign-in link has expired. Start again in the app.');
    return row;
  }
}
