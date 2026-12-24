import { publishEvent } from '@keepbox/queue';
import {
  argon2,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import {
  assertSharingAllowed,
  authorize,
  effectiveRole,
  forbidden,
  invalid,
  notFound,
  roleAllows,
} from '@keepbox/authz';
import {
  elevated,
  schema,
  withPrincipal,
  withSystem,
  type Database,
  type LinkScope,
  type Tx,
} from '@keepbox/db';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { FilesService, FileNode, ListedNode } from './service.ts';

export type ShareLink = typeof schema.links.$inferSelect;

export interface LinkPolicy {
  /** Administrators can switch public links off for the whole installation. */
  enabled: boolean;
  /** Longest allowed lifetime in days (0 = no limit; links may then be permanent). */
  maxDays: number;
}

/** What a visitor sees before (and after) unlocking a link: never the token or owner details. */
export interface PublicLinkInfo {
  name: string;
  /** A shared file or folder, or a Photos album (CLOUD-26). */
  kind: FileNode['kind'] | 'album';
  scope: LinkScope;
  requiresPassword: boolean;
  expiresAt: Date | null;
  size: number | null;
  mimeType: string | null;
}

export class LinkUnavailableError extends Error {
  override name = 'LinkUnavailableError';
  readonly statusCode = 404;
  constructor() {
    super('This link doesn’t exist, has expired or was turned off');
  }
}

/** Too many wrong passwords for this link lately, from anyone. Maps to 429. */
export class LinkLockedError extends Error {
  override name = 'LinkLockedError';
  readonly statusCode = 429;
  constructor() {
    super('Too many wrong passwords for this link. Try again later.');
  }
}

export class LinkPasswordError extends Error {
  override name = 'LinkPasswordError';
  readonly statusCode = 401;
  constructor(message = 'This link is password protected') {
    super(message);
  }
}

const argon2Async = promisify(argon2);
const ARGON = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 } as const;
const SESSION_HOURS = 12;
const MIN_PASSWORD = 8;
/**
 * Wrong passwords a link takes, from anyone, before it starts refusing
 * attempts: for 1 minute, doubling with each further wrong one, up to an
 * hour. The right password resets it.
 */
const FREE_FAILURES = 10;
const MAX_LOCK_MINUTES = 60;
const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');
const b64 = (b: Buffer) => b.toString('base64').replace(/=+$/, '');

async function hashPassword(password: string) {
  const salt = randomBytes(16);
  const h = await argon2Async('argon2id', { message: password, nonce: salt, ...ARGON });
  return `$argon2id$v=19$m=${ARGON.memory},t=${ARGON.passes},p=${ARGON.parallelism}$${b64(salt)}$${b64(h)}`;
}

async function verifyPassword(phc: string, password: string) {
  const m = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([^$]+)\$([^$]+)$/.exec(phc);
  if (!m) return false;
  const expected = Buffer.from(m[5]!, 'base64');
  const got = await argon2Async('argon2id', {
    message: password,
    nonce: Buffer.from(m[4]!, 'base64'),
    memory: Number(m[1]),
    passes: Number(m[2]),
    parallelism: Number(m[3]),
    tagLength: expected.length,
  });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Public share links (CLOUD-21, ADR-0018).
 *
 * - **Tokens:** 256-bit random, shown once, stored only as SHA-256.
 * - **Scopes:** `view` and `edit` links are ordinary grants (viewer/editor) to
 *   a `link` principal, so the permission engine and row-level security
 *   enforce them like any other share. `upload` (file drop) grants no read
 *   access at all; the service adds files on the link's behalf.
 * - **Lifecycle:** passwords are argon2id. Expiry is enforced by the grant
 *   itself. Revocation deletes the grant, so it applies to the next request.
 * - **Audit:** every create, revoke, open and download goes to `audit.events`.
 */
export class ShareLinks {
  readonly #db: Database;
  readonly #files: FilesService;
  readonly #policy: LinkPolicy;
  readonly #sessionKey: Buffer;

  constructor(
    db: Database,
    files: FilesService,
    options: { appSecret: string; policy: LinkPolicy },
  ) {
    this.#db = db;
    this.#files = files;
    this.#policy = options.policy;
    this.#sessionKey = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(options.appSecret),
        Buffer.alloc(0),
        'cloud:link-session:v1',
        32,
      ),
    );
  }

  get policy(): LinkPolicy {
    return this.#policy;
  }

  // ---------------------------------------------------------------- owners

  async create(
    userId: string,
    input: ({ nodeId: string; albumId?: undefined } | { albumId: string; nodeId?: undefined }) & {
      scope: LinkScope;
      expiresAt?: Date | null;
      password?: string | null;
      label?: string | null;
    },
    meta: { ip: string | null } = { ip: null },
  ): Promise<{ link: ShareLink; token: string }> {
    if (!this.#policy.enabled) throw forbidden('Public links are turned off on this installation');
    const expiresAt = input.expiresAt ?? null;
    if (expiresAt && expiresAt.getTime() <= Date.now())
      throw invalid('Expiry must be in the future');
    if (this.#policy.maxDays > 0) {
      const limit = Date.now() + this.#policy.maxDays * 86_400_000;
      if (!expiresAt || expiresAt.getTime() > limit) {
        throw invalid(`Links on this installation must expire within ${this.#policy.maxDays} days`);
      }
    }
    // Existing links keep working with shorter passwords; new ones need 8 (security review L6).
    if (
      input.password !== undefined &&
      input.password !== null &&
      input.password.length < MIN_PASSWORD
    ) {
      throw invalid(`Link passwords must be at least ${MIN_PASSWORD} characters`);
    }

    const token = randomBytes(32).toString('base64url');
    const passwordHash = input.password ? await hashPassword(input.password) : null;

    const link = await withPrincipal(this.#db, userId, async (tx) => {
      if (input.albumId) {
        // Albums (CLOUD-26): view links only. The grant on the album makes it and
        // its items visible to the link (row-level security), and nothing else.
        await authorize(tx, 'share', { type: 'media.album', id: input.albumId });
        const [album] = await tx
          .select()
          .from(schema.albums)
          .where(eq(schema.albums.id, input.albumId));
        if (!album) throw notFound();
        if (input.scope !== 'view') throw invalid('Album links are view links');
        await assertSharingAllowed(tx, album.spaceId, 'links');
        return elevated(tx, async () => {
          const [row] = await tx
            .insert(schema.links)
            .values({
              resourceType: 'media.album',
              resourceId: album.id,
              spaceId: album.spaceId,
              scope: 'view',
              tokenHash: hashToken(token),
              label: input.label?.trim() || null,
              passwordHash,
              expiresAt,
              createdBy: userId,
            })
            .returning();
          await tx.insert(schema.grants).values({
            resourceType: 'media.album',
            resourceId: album.id,
            principalType: 'link',
            principalId: row!.id,
            role: 'viewer',
            grantedBy: userId,
            expiresAt,
          });
          await auditTx(tx, 'link.created', { userId, ip: meta.ip }, album.id, {
            linkId: row!.id,
            scope: 'view',
            expiresAt,
            password: Boolean(passwordHash),
            resourceType: 'media.album',
            name: album.title,
          });
          return row!;
        });
      }
      const nodeId = input.nodeId!;
      const role = await authorize(tx, 'share', { type: 'files.node', id: nodeId });
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.trashedAt) throw notFound();
      if (input.scope !== 'view' && node.kind !== 'folder')
        throw invalid('Upload links are for folders');
      if (input.scope !== 'view' && !roleAllows(role, 'edit'))
        throw forbidden('You can only share view links');
      await assertSharingAllowed(tx, node.spaceId, 'links');

      return elevated(tx, async () => {
        const [row] = await tx
          .insert(schema.links)
          .values({
            resourceType: 'files.node',
            resourceId: node.id,
            spaceId: node.spaceId,
            scope: input.scope,
            tokenHash: hashToken(token),
            label: input.label?.trim() || null,
            passwordHash,
            expiresAt,
            createdBy: userId,
          })
          .returning();
        if (input.scope !== 'upload') {
          await tx.insert(schema.grants).values({
            resourceType: 'files.node',
            resourceId: node.id,
            principalType: 'link',
            principalId: row!.id,
            role: input.scope === 'edit' ? 'editor' : 'viewer',
            grantedBy: userId,
            expiresAt,
          });
        }
        await auditTx(tx, 'link.created', { userId, ip: meta.ip }, node.id, {
          linkId: row!.id,
          scope: input.scope,
          expiresAt,
          password: Boolean(passwordHash),
        });
        return row!;
      });
    });
    return { link, token };
  }

  /** Active links on an item, for people who may see who has access (editors and owners). */
  async list(
    userId: string,
    nodeId: string,
    resourceType: 'files.node' | 'media.album' = 'files.node',
  ): Promise<ShareLink[]> {
    return withPrincipal(this.#db, userId, async (tx) => {
      await authorize(tx, 'list_access', { type: resourceType, id: nodeId });
      return elevated(tx, () =>
        tx
          .select()
          .from(schema.links)
          .where(and(eq(schema.links.resourceId, nodeId), isNull(schema.links.revokedAt)))
          .orderBy(desc(schema.links.createdAt)),
      );
    });
  }

  /** Turns a link off immediately. Allowed for its creator (while they can share) and for owners. */
  async revoke(
    userId: string,
    linkId: string,
    meta: { ip: string | null } = { ip: null },
  ): Promise<void> {
    await withPrincipal(this.#db, userId, async (tx) => {
      const link = await elevated(tx, async () => {
        const [row] = await tx.select().from(schema.links).where(eq(schema.links.id, linkId));
        return row;
      });
      if (!link || link.revokedAt) throw notFound();
      const role = await effectiveRole(tx, { type: link.resourceType, id: link.resourceId });
      if (!role) throw notFound();
      const allowed =
        roleAllows(role, 'manage_access') ||
        (link.createdBy === userId && roleAllows(role, 'share'));
      if (!allowed)
        throw forbidden('Only owners or the person who created this link can turn it off');
      await elevated(tx, async () => {
        await tx
          .update(schema.links)
          .set({ revokedAt: new Date() })
          .where(eq(schema.links.id, linkId));
        await tx.delete(schema.grants).where(eq(schema.grants.principalId, linkId));
        await auditTx(tx, 'link.revoked', { userId, ip: meta.ip }, link.resourceId, { linkId });
      });
    });
  }

  // --------------------------------------------------------------- visitors

  /** Looks a token up. Expired, revoked or trashed links all look the same: unavailable. */
  async #resolve(token: string): Promise<{
    link: ShareLink;
    node: FileNode | null;
    album: { title: string } | null;
    size: number | null;
    mimeType: string | null;
  }> {
    if (!token || token.length > 100) throw new LinkUnavailableError();
    const found = await withSystem(this.#db, async (tx) => {
      const [link] = await tx
        .select()
        .from(schema.links)
        .where(eq(schema.links.tokenHash, hashToken(token)));
      if (!link) return null;
      // Suspended by the space's sharing rules (CLOUD-66), or because whoever
      // made it has been disabled: the same 404 as a revoked link.
      const [rules] = await tx.execute<{ ok: boolean }>(
        sql`select authz.sharing_allows(${link.spaceId}::uuid, 'link')
              and authz.grantor_active(${link.createdBy}::uuid) as ok`,
      );
      if (!rules?.ok) return null;
      if (link.resourceType === 'media.album') {
        const [album] = await tx
          .select({ title: schema.albums.title })
          .from(schema.albums)
          .where(eq(schema.albums.id, link.resourceId));
        return album ? { link, node: null, album, size: null, mimeType: null } : null;
      }
      const [row] = await tx
        .select({
          node: schema.nodes,
          size: schema.versions.sizeBytes,
          mimeType: schema.versions.mimeType,
        })
        .from(schema.nodes)
        .leftJoin(schema.versions, eq(schema.versions.id, schema.nodes.currentVersionId))
        .where(eq(schema.nodes.id, link.resourceId));
      return row ? { link, album: null, ...row } : null;
    });
    if (
      !found ||
      found.link.revokedAt ||
      (found.link.expiresAt && found.link.expiresAt.getTime() <= Date.now()) ||
      found.node?.trashedAt ||
      !this.#policy.enabled
    ) {
      throw new LinkUnavailableError();
    }
    return found;
  }

  async info(token: string): Promise<PublicLinkInfo> {
    const { link, node, album, size, mimeType } = await this.#resolve(token);
    return {
      name: node?.name ?? album?.title ?? '',
      kind: node?.kind ?? 'album',
      scope: link.scope,
      requiresPassword: link.passwordHash !== null,
      expiresAt: link.expiresAt,
      size,
      mimeType,
    };
  }

  /**
   * Opens a link (checking its password if it has one) and returns a signed
   * session token valid for 12 hours. The session is bound to this link and
   * its current password, so changing or revoking either ends it.
   */
  async open(
    token: string,
    password: string | undefined,
    meta: { ip: string | null },
  ): Promise<{ session: string; expiresAt: Date }> {
    const { link } = await this.#resolve(token);
    if (link.passwordHash) {
      if (!password) throw new LinkPasswordError();
      // Counted per link, so guesses spread over many addresses add up too.
      if (link.lockedUntil && link.lockedUntil.getTime() > Date.now()) throw new LinkLockedError();
      if (!(await verifyPassword(link.passwordHash, password))) {
        await this.#wrongPassword(link.id, meta.ip);
        throw new LinkPasswordError('Wrong password');
      }
    }
    await withSystem(this.#db, async (tx) => {
      await tx
        .update(schema.links)
        .set({
          accessCount: sql`${schema.links.accessCount} + 1`,
          lastAccessedAt: new Date(),
          failedAttempts: 0,
          lockedUntil: null,
        })
        .where(eq(schema.links.id, link.id));
      await auditTx(tx, 'link.opened', { linkId: link.id, ip: meta.ip }, link.resourceId, {});
    });
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3_600_000);
    const body = Buffer.from(
      JSON.stringify({
        l: link.id,
        p: passwordStamp(link),
        e: Math.floor(expiresAt.getTime() / 1000),
      }),
    ).toString('base64url');
    return { session: `${body}.${this.#sign(body)}`, expiresAt };
  }

  /** Counts a wrong password against the link, locking it once there are too many. */
  async #wrongPassword(linkId: string, ip: string | null) {
    await withSystem(this.#db, async (tx) => {
      const [row] = await tx
        .update(schema.links)
        .set({
          failedAttempts: sql`${schema.links.failedAttempts} + 1`,
          lockedUntil: sql`case when ${schema.links.failedAttempts} + 1 > ${FREE_FAILURES}
            then now() + least(
              interval '1 minute' * power(2, ${schema.links.failedAttempts} + 1 - ${FREE_FAILURES} - 1),
              interval '${sql.raw(String(MAX_LOCK_MINUTES))} minutes')
            else ${schema.links.lockedUntil} end`,
        })
        .where(eq(schema.links.id, linkId))
        .returning({ failed: schema.links.failedAttempts, lockedUntil: schema.links.lockedUntil });
      if (row?.lockedUntil && row.failed === FREE_FAILURES + 1) {
        await auditTx(tx, 'link.locked', { linkId, ip }, null, { failedAttempts: row.failed });
      }
    });
  }

  /** Validates a visitor's request: the link must still be live and the session must match it. */
  async access(token: string, session: string | undefined): Promise<ShareLink> {
    const { link } = await this.#resolve(token);
    const [body, sig] = (session ?? '').split('.');
    if (!body || !sig) throw new LinkPasswordError('Open the link first');
    const good = Buffer.from(this.#sign(body));
    const given = Buffer.from(sig);
    if (good.length !== given.length || !timingSafeEqual(good, given))
      throw new LinkPasswordError('Open the link first');
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as {
      l: string;
      p: string;
      e: number;
    };
    if (claims.l !== link.id || claims.p !== passwordStamp(link) || claims.e * 1000 <= Date.now()) {
      throw new LinkPasswordError('Your access to this link has expired; open it again');
    }
    return link;
  }

  #sign(body: string) {
    return createHmac('sha256', this.#sessionKey).update(body).digest('base64url');
  }

  /** The shared folder's contents (or the shared file), as the link sees them. */
  async listItems(link: ShareLink, folderId: string | null): Promise<ListedNode[]> {
    if (link.scope === 'upload' || link.resourceType !== 'files.node') return []; // file drops never reveal contents
    const root = await this.#files.get({ linkId: link.id }, link.resourceId);
    if (root.node.kind === 'file') {
      return [
        {
          ...root.node,
          size: root.current?.sizeBytes ?? null,
          mimeType: root.current?.mimeType ?? null,
          modifiedAt: root.current?.fileModifiedAt ?? root.node.updatedAt,
        },
      ];
    }
    return this.#files.list(
      { linkId: link.id },
      { spaceId: link.spaceId, parentId: folderId ?? link.resourceId },
    );
  }

  /** Breadcrumbs within the link: the folder and its ancestors up to the shared folder. */
  async folder(link: ShareLink, folderId: string) {
    if (link.scope === 'upload' || link.resourceType !== 'files.node') throw notFound();
    const { node, ancestors } = await this.#files.get({ linkId: link.id }, folderId);
    // Only the part of the path inside the shared folder (RLS already hides anything above it).
    const start = ancestors.findIndex((a) => a.id === link.resourceId);
    return { node, ancestors: start >= 0 ? ancestors.slice(start + 1) : [] };
  }

  async openContent(
    link: ShareLink,
    nodeId: string,
    options: { range?: { start: number; end?: number }; ip: string | null },
  ) {
    if (link.scope === 'upload' || link.resourceType !== 'files.node') throw notFound();
    const opened = await this.#files.openContent(
      { linkId: link.id },
      nodeId,
      options.range ? { range: options.range } : {},
    );
    if (!options.range || options.range.start === 0) {
      await withSystem(this.#db, (tx) =>
        auditTx(tx, 'link.downloaded', { linkId: link.id, ip: options.ip }, nodeId, {
          name: opened.node.name,
        }),
      );
    }
    return opened;
  }

  /**
   * Adds a file through the link. Edit links act as the link (an editor of
   * the shared folder). File-drop links can't read the folder, so the system
   * adds the file on their behalf, always under a fresh name, so nothing in
   * the folder can be overwritten or even detected.
   */
  async upload(
    link: ShareLink,
    input: {
      parentId: string | null;
      name: string;
      body: Readable;
      contentType?: string;
      expectedSize?: number;
    },
    meta: { ip: string | null },
  ) {
    if (link.scope === 'view' || link.resourceType !== 'files.node')
      throw forbidden('This link doesn’t allow uploads');
    const drop = link.scope === 'upload';
    if (drop && input.parentId && input.parentId !== link.resourceId) throw notFound();
    const result = await this.#files.upload(
      drop ? { system: true, viaLink: link.id } : { linkId: link.id },
      {
        spaceId: link.spaceId,
        parentId: input.parentId ?? link.resourceId,
        name: input.name,
        body: input.body,
        onConflict: drop ? 'rename' : 'version',
        ...(input.contentType && { contentType: input.contentType }),
        ...(input.expectedSize !== undefined && { expectedSize: input.expectedSize }),
      },
    );
    await withSystem(this.#db, async (tx) => {
      await auditTx(tx, 'link.uploaded', { linkId: link.id, ip: meta.ip }, result.node.id, {
        name: result.node.name,
        size: result.version.sizeBytes,
      });
      // Tell whoever made the link (CLOUD-48).
      await publishEvent(tx, 'sharing.link.uploaded@v1', {
        linkId: link.id,
        createdBy: link.createdBy,
        folderId: result.node.parentId ?? link.resourceId,
        nodeId: result.node.id,
        name: result.node.name,
      });
    });
    return result;
  }
}

/** The password part of a session: changing the password invalidates sessions. */
const passwordStamp = (link: ShareLink) =>
  link.passwordHash
    ? createHash('sha256').update(link.passwordHash).digest('base64url').slice(0, 12)
    : '-';

/** Appends an audit event. Must run in system context (the audit log is system-only). */
export async function auditTx(
  tx: Tx,
  action: string,
  actor: { userId?: string; linkId?: string; ip: string | null },
  resourceId: string | null,
  details: Record<string, unknown>,
) {
  await tx.insert(schema.auditEvents).values({
    action,
    actorUserId: actor.userId ?? null,
    actorLinkId: actor.linkId ?? null,
    resourceType: resourceId ? 'files.node' : null,
    resourceId,
    details,
    ip: actor.ip,
  });
}
