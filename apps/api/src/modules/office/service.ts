import { createHmac, createPublicKey, hkdfSync, timingSafeEqual, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';
import { authorize, effectiveRole, notFound as authzNotFound, roleAllows } from '@keepbox/authz';
import {
  elevated,
  schema,
  withLink,
  withPrincipal,
  withSystem,
  type Database,
  type OfficeDiscovery,
  type Tx,
} from '@keepbox/db';
import { auditTx, type FilesService } from '@keepbox/files';
import { publishEvent } from '@keepbox/queue';
import { and, eq, gt, sql } from 'drizzle-orm';
import { HttpError } from '../../http-error.ts';

/**
 * Office documents through a WOPI office server (CLOUD-28, ADR-0025).
 *
 * Keepbox is the WOPI host: the office server (Collabora, ONLYOFFICE,
 * Euro-Office) fetches and saves files through `/api/v1/wopi/files/:id`
 * with an access token Keepbox issued for one file and one person (or share
 * link). Every WOPI call re-checks that person's current access, so taking
 * access away takes effect at once, not when the token expires.
 */

/** Who an editing session is for. */
export type OfficeActor = { userId: string } | { linkId: string };

interface TokenClaims {
  /** The file. */
  f: string;
  /** User or link. */
  u?: string;
  l?: string;
  /** Unix expiry (seconds). */
  e: number;
}

export interface OfficeSettings {
  newFormat: 'ooxml' | 'odf';
  serverUrl: string;
  discoveryUrl: string | null;
  source: 'admin' | 'installation';
  wopiUrl: string | null;
  enabled: boolean;
  discovery: OfficeDiscovery | null;
  lastCheck: { at: Date; ok: boolean; error: string | null } | null;
}

/** Editing sessions last a working day; each WOPI call re-checks access anyway. */
const TOKEN_HOURS = 10;
const LOCK_MINUTES = 30;
const MAX_LOCK = 1024;

/** WOPI says 409 with the current lock (or "" if none) in X-WOPI-Lock. */
export class LockMismatchError extends HttpError {
  readonly currentLock: string;
  constructor(currentLock: string, message = 'Lock mismatch') {
    super(409, message);
    this.currentLock = currentLock;
  }
}

/** Parses an office server's WOPI discovery XML (no XML library needed for its flat shape). */
export function parseDiscovery(xml: string): OfficeDiscovery {
  const actions: OfficeDiscovery['actions'] = {};
  const attr = (tag: string, name: string) =>
    new RegExp(`\\b${name}="([^"]*)"`)
      .exec(tag)?.[1]
      ?.replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&') ?? null;
  for (const m of xml.matchAll(/<action\b[^>]*>/g)) {
    const ext = attr(m[0], 'ext');
    const name = attr(m[0], 'name') as 'edit' | 'view' | 'editnew' | 'embedview' | null;
    const url = attr(m[0], 'urlsrc');
    if (!ext || !name || !url || !['edit', 'view', 'editnew', 'embedview'].includes(name)) continue;
    (actions[ext.toLowerCase()] ??= {})[name] ??= url;
  }
  const proof = /<proof-key\b[^>]*>/.exec(xml)?.[0];
  const proofKey =
    proof && attr(proof, 'modulus') && attr(proof, 'exponent')
      ? {
          modulus: attr(proof, 'modulus')!,
          exponent: attr(proof, 'exponent')!,
          oldModulus: attr(proof, 'oldmodulus') ?? attr(proof, 'modulus')!,
          oldExponent: attr(proof, 'oldexponent') ?? attr(proof, 'exponent')!,
        }
      : null;
  const productName = /<net-zone\b/.test(xml)
    ? /<app name="[^"]*"[^>]*favIconUrl="[^"]*collabora/i.test(xml)
      ? 'Collabora Online'
      : null
    : null;
  return { actions, proofKey, productName };
}

/** An editor URL from a discovery template: placeholders removed, WOPISrc added. */
export function actionUrl(template: string, wopiSrc: string, lang?: string) {
  // Templates look like ".../cool.html?<ui=UI_LLCC&><rs=DC_LLCC&>": drop the optional parts.
  const base = template.replace(/<[^>]*>/g, '').replace(/[?&]+$/, '');
  const sep = base.includes('?') ? '&' : '?';
  return `${base}${sep}WOPISrc=${encodeURIComponent(wopiSrc)}${lang ? `&lang=${encodeURIComponent(lang)}` : ''}`;
}

/** Decodes UTF-7 (RFC 2152), which WOPI uses for file names in some headers. */
export function decodeUtf7(s: string) {
  return s.replace(/\+([A-Za-z0-9+/]*)-?/g, (_m, chunk: string) => {
    if (chunk === '') return '+';
    const bytes = Buffer.from(chunk, 'base64');
    let out = '';
    for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode(bytes.readUInt16BE(i));
    return out;
  });
}

/**
 * File types that open in the office editor. Office servers also offer to
 * open images, PDFs and plain text, but Keepbox's own viewers suit those better.
 */
export const OFFICE_TYPES = new Set([
  // Text documents
  'doc',
  'docx',
  'docm',
  'dot',
  'dotx',
  'dotm',
  'odt',
  'ott',
  'fodt',
  'rtf',
  'wpd',
  // Spreadsheets
  'xls',
  'xlsx',
  'xlsm',
  'xlsb',
  'xlt',
  'xltx',
  'xltm',
  'ods',
  'ots',
  'fods',
  'csv',
  // Presentations
  'ppt',
  'pptx',
  'pptm',
  'pps',
  'ppsx',
  'pot',
  'potx',
  'odp',
  'otp',
  'fodp',
  // Drawings
  'odg',
  'otg',
  'vsd',
  'vsdx',
]);

/** Blank documents to start from (CLOUD-29), made with LibreOffice; a few KB each. */
const TEMPLATES_DIR = fileURLToPath(new URL('../../../assets/templates/', import.meta.url));
export type NewDocumentKind = 'document' | 'spreadsheet' | 'presentation';
const NEW_EXT: Record<'ooxml' | 'odf', Record<NewDocumentKind, string>> = {
  ooxml: { document: 'docx', spreadsheet: 'xlsx', presentation: 'pptx' },
  odf: { document: 'odt', spreadsheet: 'ods', presentation: 'odp' },
};
const NEW_NAME: Record<NewDocumentKind, string> = {
  document: 'New document',
  spreadsheet: 'New spreadsheet',
  presentation: 'New presentation',
};
const MIME: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
};
/** Folder name, at the top of a library, that holds its templates. */
export const TEMPLATES_FOLDER = 'Templates';

const fileExt = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';

export class OfficeService {
  readonly #db: Database;
  readonly #files: FilesService;
  readonly #publicUrl: string;
  readonly #key: Buffer;
  readonly #fetch: typeof fetch;

  constructor(
    db: Database,
    files: FilesService,
    options: { appSecret: string; publicUrl: string; fetch?: typeof fetch },
  ) {
    this.#db = db;
    this.#files = files;
    this.#publicUrl = options.publicUrl.replace(/\/+$/, '');
    this.#key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(options.appSecret),
        Buffer.alloc(0),
        'cloud:wopi-token:v1',
        32,
      ),
    );
    this.#fetch = options.fetch ?? fetch;
  }

  // ------------------------------------------------------------------ settings

  async settings(): Promise<OfficeSettings | null> {
    const [row] = await withSystem(this.#db, (tx) => tx.select().from(schema.office));
    if (!row) return null;
    return {
      newFormat: row.newFormat,
      serverUrl: row.serverUrl,
      discoveryUrl: row.discoveryUrl,
      source: row.source,
      wopiUrl: row.wopiUrl,
      enabled: row.enabled,
      discovery: row.discovery,
      lastCheck: row.lastCheckAt
        ? { at: row.lastCheckAt, ok: row.lastCheckOk ?? false, error: row.lastCheckError }
        : null,
    };
  }

  /** Fetches and parses the office server's discovery document. */
  async discover(serverUrl: string): Promise<OfficeDiscovery> {
    const url = `${serverUrl.replace(/\/+$/, '')}/hosting/discovery`;
    let res: Response;
    try {
      res = await this.#fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'follow' });
    } catch (err) {
      throw new HttpError(
        422,
        `Couldn’t reach the office server at ${url}: ${(err as Error).message}`,
      );
    }
    if (!res.ok) throw new HttpError(422, `The office server answered ${res.status} for ${url}`);
    const discovery = parseDiscovery(await res.text());
    if (!Object.keys(discovery.actions).length) {
      throw new HttpError(422, `${url} isn’t a WOPI discovery document (no editor actions found)`);
    }
    return discovery;
  }

  /** Saves the office server (checked first) or removes it. Audited. */
  async configure(
    actorId: string | null,
    input: {
      serverUrl: string;
      wopiUrl?: string | null | undefined;
      discoveryUrl?: string | null | undefined;
      enabled?: boolean | undefined;
    } | null,
    options: { source?: 'admin' | 'installation' } = {},
  ) {
    if (!input) {
      await withSystem(this.#db, async (tx) => {
        await tx.delete(schema.office);
        await auditTx(
          tx,
          'office.removed',
          { ...(actorId && { userId: actorId }), ip: null },
          null,
          {},
        );
      });
      return null;
    }
    const serverUrl = input.serverUrl.replace(/\/+$/, '');
    const discoveryUrl = input.discoveryUrl?.replace(/\/+$/, '') || null;
    const discovery = await this.discover(discoveryUrl ?? serverUrl);
    const values = {
      serverUrl,
      discoveryUrl,
      source: options.source ?? ('admin' as const),
      wopiUrl: input.wopiUrl?.replace(/\/+$/, '') || null,
      enabled: input.enabled ?? true,
      discovery,
      lastCheckAt: new Date(),
      lastCheckOk: true,
      lastCheckError: null,
      updatedAt: new Date(),
    };
    await withSystem(this.#db, async (tx) => {
      await tx
        .insert(schema.office)
        .values({ singleton: true, ...values })
        .onConflictDoUpdate({ target: schema.office.singleton, set: values });
      await auditTx(
        tx,
        'office.configured',
        { ...(actorId && { userId: actorId }), ip: null },
        null,
        {
          source: values.source,
          serverUrl,
          wopiUrl: values.wopiUrl,
          formats: Object.keys(discovery.actions).length,
        },
      );
    });
    return this.settings();
  }

  /**
   * Re-checks the configured server (admin "Test", and every few minutes from
   * the API), recording the result. Going from working to failing (or back)
   * tells administrators (CLOUD-48), once per change even with several API
   * processes checking.
   */
  async check() {
    const current = await this.settings();
    if (!current) throw new HttpError(404, 'No office server is set up');
    let discovery: OfficeDiscovery | null = null;
    let error: string | null = null;
    try {
      discovery = await this.discover(current.discoveryUrl ?? current.serverUrl);
    } catch (err) {
      error = (err as Error).message.slice(0, 500);
    }
    await withSystem(this.#db, async (tx) => {
      const [before] = await tx
        .select({ ok: schema.office.lastCheckOk, enabled: schema.office.enabled })
        .from(schema.office)
        .for('update');
      await tx.update(schema.office).set({
        ...(discovery && { discovery }),
        lastCheckAt: new Date(),
        lastCheckOk: error === null,
        lastCheckError: error,
      });
      const ok = error === null;
      // First failure after working, or recovery after a failure.
      if (before?.enabled && before.ok !== null && before.ok !== ok) {
        await publishEvent(tx, 'admin.office.health@v1', { ok, message: error });
      }
    });
    return this.settings();
  }

  /**
   * The bundled office server (OFFICE_URL), connected at startup when no one
   * has set one up yet. An administrator's choice is never overwritten, and
   * an office server that isn't up yet is retried for a while.
   */
  async connectInstallationServer(
    env: { serverUrl: string; discoveryUrl?: string | undefined; wopiUrl?: string | undefined },
    log: { info: (o: object, m: string) => void; warn: (o: object, m: string) => void },
    options: { attempts?: number; delayMs?: number } = {},
  ) {
    const attempts = options.attempts ?? 30;
    for (let i = 1; i <= attempts; i++) {
      const current = await this.settings();
      if (current?.source === 'admin') return 'admin';
      try {
        await this.configure(
          null,
          {
            serverUrl: env.serverUrl,
            discoveryUrl: env.discoveryUrl ?? null,
            wopiUrl: env.wopiUrl ?? null,
          },
          { source: 'installation' },
        );
        log.info({ serverUrl: env.serverUrl }, 'office server connected');
        return 'connected';
      } catch (err) {
        if (i === attempts) {
          log.warn(
            { err: (err as Error).message },
            'office server not reachable; documents open as previews',
          );
          return 'unreachable';
        }
        await new Promise((r) => setTimeout(r, options.delayMs ?? 10_000));
      }
    }
    return 'unreachable';
  }

  /** The format new documents are made in (admins choose). */
  async setNewFormat(actorId: string, format: 'ooxml' | 'odf') {
    await withSystem(this.#db, async (tx) => {
      const updated = await tx.update(schema.office).set({ newFormat: format }).returning();
      if (!updated.length) throw new HttpError(404, 'No office server is set up');
      await auditTx(tx, 'office.new-format', { userId: actorId, ip: null }, null, { format });
    });
  }

  // ----------------------------------------------------------- new documents

  /**
   * Creates a document, spreadsheet or presentation (CLOUD-29): from a blank
   * one in the installation's format, or as a copy of a template. The name
   * is made unique in the folder ("New document (1).docx").
   */
  async newDocument(
    userId: string,
    input: {
      spaceId: string;
      parentId: string | null;
      kind?: NewDocumentKind | undefined;
      templateId?: string | undefined;
      name?: string | undefined;
    },
  ) {
    let ext: string;
    let body;
    if (input.templateId) {
      const template = await this.#files.openContent(userId, input.templateId);
      ext = fileExt(template.node.name);
      if (!OFFICE_TYPES.has(ext)) throw new HttpError(400, 'That template isn’t a document');
      body = template.stream.body;
    } else {
      if (!input.kind) throw new HttpError(400, 'Choose a kind of document or a template');
      const s = await this.settings();
      ext = NEW_EXT[s?.newFormat ?? 'ooxml'][input.kind];
      body = createReadStream(`${TEMPLATES_DIR}blank.${ext}`);
    }
    const base = (input.name?.trim() || (input.kind ? NEW_NAME[input.kind] : 'New document'))
      .replace(/\.[a-z0-9]{1,5}$/i, '')
      .slice(0, 200);
    const { node } = await this.#files.upload(userId, {
      spaceId: input.spaceId,
      parentId: input.parentId,
      name: `${base}.${ext}`,
      body,
      contentType: MIME[ext] ?? 'application/octet-stream',
      onConflict: 'rename',
    });
    return node;
  }

  /**
   * Templates (CLOUD-29): documents in a "Templates" folder at the top of
   * this library and of the person's own library, which they can read.
   */
  async templates(userId: string, spaceId: string | null) {
    return withPrincipal(this.#db, userId, async (tx) => {
      const personal = await tx
        .select({ id: schema.spaces.id })
        .from(schema.spaces)
        .where(and(eq(schema.spaces.ownerUserId, userId), eq(schema.spaces.kind, 'personal')));
      const spaces = [...new Set([spaceId, personal[0]?.id].filter((x): x is string => !!x))];
      if (!spaces.length) return [];
      const rows = await tx.execute<{
        id: string;
        name: string;
        space_id: string;
        updated_at: Date;
      }>(sql`
        select f.id, f.name, f.space_id, f.updated_at from files.nodes f
        join files.nodes t on t.id = f.parent_id
        where t.parent_id is null and t.kind = 'folder' and t.name = ${TEMPLATES_FOLDER}
          and t.trashed_at is null and f.trashed_at is null and f.kind = 'file'
          and t.space_id = any(${`{${spaces.join(',')}}`}::uuid[])
        order by lower(f.name)`);
      return [...rows]
        .filter((r) => OFFICE_TYPES.has(fileExt(r.name)))
        .map((r) => ({ id: r.id, name: r.name, spaceId: r.space_id }));
    });
  }

  /** Keepbox's base URL as the office server reaches it. */
  #wopiBase(s: OfficeSettings) {
    return s.wopiUrl ?? this.#publicUrl;
  }

  /** Which file extensions open in the editor (for the web app), and whether they can be edited. */
  async capabilities() {
    const s = await this.settings();
    if (!s?.enabled || !s.discovery) return { enabled: false, edit: [], view: [] };
    const types = Object.entries(s.discovery.actions).filter(([ext]) => OFFICE_TYPES.has(ext));
    const edit = types.filter(([, a]) => a.edit).map(([ext]) => ext);
    const view = types.filter(([, a]) => a.view || a.edit).map(([ext]) => ext);
    return { enabled: true, edit, view };
  }

  // -------------------------------------------------------------------- tokens

  #sign(body: string) {
    return createHmac('sha256', this.#key).update(body).digest('base64url');
  }

  issueToken(actor: OfficeActor, nodeId: string, now = Date.now()) {
    const claims: TokenClaims = {
      f: nodeId,
      ...('userId' in actor ? { u: actor.userId } : { l: actor.linkId }),
      e: Math.floor(now / 1000) + TOKEN_HOURS * 3600,
    };
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
    return { token: `${body}.${this.#sign(body)}`, ttl: claims.e * 1000 };
  }

  /** Validates a token for this file; returns who it's for. Anything wrong is a plain 401. */
  verifyToken(token: string | undefined, nodeId: string, now = Date.now()): OfficeActor {
    const fail = () => new HttpError(401, 'Invalid or expired access token');
    const [body, sig] = (token ?? '').split('.');
    if (!body || !sig || body.length > 2000) throw fail();
    const good = Buffer.from(this.#sign(body));
    const given = Buffer.from(sig);
    if (good.length !== given.length || !timingSafeEqual(good, given)) throw fail();
    let claims: TokenClaims;
    try {
      claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as TokenClaims;
    } catch {
      throw fail();
    }
    if (claims.f !== nodeId || claims.e * 1000 <= now) throw fail();
    if (claims.u) return { userId: claims.u };
    if (claims.l) return { linkId: claims.l };
    throw fail();
  }

  /**
   * Verifies X-WOPI-Proof (when the office server publishes proof keys):
   * the request really comes from the configured office server.
   */
  async verifyProof(
    headers: Record<string, string | string[] | undefined>,
    token: string,
    path: string,
  ) {
    const s = await this.settings();
    const key = s?.discovery?.proofKey;
    if (!s || !key) return; // the server doesn't sign requests
    const proof = headers['x-wopi-proof'];
    const oldProof = headers['x-wopi-proofold'];
    const stamp = headers['x-wopi-timestamp'];
    if (typeof proof !== 'string' || typeof stamp !== 'string') {
      throw new HttpError(401, 'Missing WOPI proof');
    }
    // Timestamps are .NET ticks (100 ns since 0001-01-01); allow 20 minutes.
    // Anything but digits is refused here (BigInt would throw, and answer 500).
    if (!/^\d{1,19}$/.test(stamp)) throw new HttpError(401, 'Invalid WOPI proof');
    const ticks = BigInt(stamp);
    const ms = Number((ticks - 621355968000000000n) / 10000n);
    if (Math.abs(Date.now() - ms) > 20 * 60_000) throw new HttpError(401, 'Stale WOPI proof');
    const url = `${this.#wopiBase(s)}${path}`.toUpperCase();
    const tokenBytes = Buffer.from(token, 'utf8');
    const urlBytes = Buffer.from(url, 'utf8');
    const int = (n: number) => {
      const b = Buffer.alloc(4);
      b.writeInt32BE(n);
      return b;
    };
    const stampBytes = Buffer.alloc(8);
    stampBytes.writeBigInt64BE(ticks);
    const expected = Buffer.concat([
      int(tokenBytes.length),
      tokenBytes,
      int(urlBytes.length),
      urlBytes,
      int(8),
      stampBytes,
    ]);
    const keyOf = (modulus: string, exponent: string) =>
      createPublicKey({
        key: {
          kty: 'RSA',
          n: Buffer.from(modulus, 'base64').toString('base64url'),
          e: Buffer.from(exponent, 'base64').toString('base64url'),
        },
        format: 'jwk',
      });
    const ok = (sig: unknown, k: ReturnType<typeof keyOf>) =>
      typeof sig === 'string' && verify('RSA-SHA256', expected, k, Buffer.from(sig, 'base64'));
    const current = keyOf(key.modulus, key.exponent);
    const old = keyOf(key.oldModulus, key.oldExponent);
    if (ok(proof, current) || ok(oldProof, current) || ok(proof, old)) return;
    throw new HttpError(401, 'Invalid WOPI proof');
  }

  // ------------------------------------------------------------------ sessions

  #as<T>(actor: OfficeActor, fn: (tx: Tx) => Promise<T>) {
    return 'userId' in actor
      ? withPrincipal(this.#db, actor.userId, fn)
      : withLink(this.#db, actor.linkId, fn);
  }

  /**
   * Opens a file in the editor: the editor URL and a token for the office
   * server. Editors get the edit view; everyone else the read-only view.
   */
  async openSession(
    actor: OfficeActor,
    nodeId: string,
    options: { ip: string | null; lang?: string },
  ) {
    const s = await this.settings();
    if (!s?.enabled || !s.discovery) throw new HttpError(409, 'No office server is set up');
    const { node, canWrite } = await this.#as(actor, async (tx) => {
      const role = await authorize(tx, 'view', { type: 'files.node', id: nodeId });
      const [n] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!n || n.kind !== 'file' || n.trashedAt) throw authzNotFound();
      return { node: n, canWrite: roleAllows(role, 'edit') };
    });
    const actions = OFFICE_TYPES.has(fileExt(node.name))
      ? s.discovery.actions[fileExt(node.name)]
      : undefined;
    const mode: 'edit' | 'view' = canWrite && actions?.edit ? 'edit' : 'view';
    const template = actions?.[mode] ?? actions?.view ?? actions?.edit;
    if (!template) throw new HttpError(415, 'The office server can’t open this kind of file');
    const { token, ttl } = this.issueToken(actor, nodeId);
    const wopiSrc = `${this.#wopiBase(s)}/api/v1/wopi/files/${nodeId}`;
    await withSystem(this.#db, (tx) =>
      auditTx(
        tx,
        'office.opened',
        {
          ...('userId' in actor ? { userId: actor.userId } : { linkId: actor.linkId }),
          ip: options.ip,
        },
        nodeId,
        {
          name: node.name,
          mode,
        },
      ),
    );
    return {
      url: actionUrl(template, wopiSrc, options.lang),
      accessToken: token,
      accessTokenTtl: ttl,
      mode,
      name: node.name,
    };
  }

  // ---------------------------------------------------------------------- WOPI

  /** CheckFileInfo: what the office server needs to know about the file and the person. */
  async checkFileInfo(actor: OfficeActor, nodeId: string) {
    return this.#as(actor, async (tx) => {
      const role = await effectiveRole(tx, { type: 'files.node', id: nodeId });
      if (!role) throw new HttpError(404, 'Not Found');
      const [node] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      if (!node || node.kind !== 'file' || node.trashedAt) throw new HttpError(404, 'Not Found');
      const [version] = node.currentVersionId
        ? await tx
            .select()
            .from(schema.versions)
            .where(eq(schema.versions.id, node.currentVersionId))
        : [];
      const user =
        'userId' in actor
          ? (
              await elevated(tx, () =>
                tx.select().from(schema.users).where(eq(schema.users.id, actor.userId)),
              )
            )[0]
          : undefined;
      const canWrite = roleAllows(role, 'edit');
      return {
        BaseFileName: node.name,
        Size: version?.sizeBytes ?? 0,
        Version: version?.id ?? 'empty',
        LastModifiedTime: (version?.createdAt ?? node.updatedAt).toISOString(),
        OwnerId: node.createdBy ?? node.spaceId,
        UserId: 'userId' in actor ? actor.userId : `link-${actor.linkId}`,
        UserFriendlyName: user?.displayName ?? 'Guest',
        IsAnonymousUser: !('userId' in actor),
        UserCanWrite: canWrite,
        ReadOnly: !canWrite,
        UserCanNotWriteRelative: !canWrite || !('userId' in actor),
        UserCanRename: canWrite && 'userId' in actor,
        SupportsUpdate: true,
        SupportsLocks: true,
        SupportsGetLock: true,
        SupportsRename: true,
        SupportsExtendedLockLength: true,
        PostMessageOrigin: new URL(this.#publicUrl).origin,
        // Collabora: Keepbox's own header shows the name and a close button.
        EnableOwnerTermination: false,
        HidePrintOption: false,
        HideSaveOption: false,
        DisablePrint: false,
      };
    });
  }

  /** GetFile: the current content. */
  async getFile(actor: OfficeActor, nodeId: string) {
    const opened = await this.#files.openContent(
      'userId' in actor ? actor.userId : { linkId: actor.linkId },
      nodeId,
    );
    return opened;
  }

  async #currentLock(nodeId: string) {
    const [row] = await withSystem(this.#db, (tx) =>
      tx
        .select()
        .from(schema.wopiLocks)
        .where(
          and(eq(schema.wopiLocks.nodeId, nodeId), gt(schema.wopiLocks.expiresAt, new Date())),
        ),
    );
    return row?.lock ?? '';
  }

  async #canEdit(actor: OfficeActor, nodeId: string) {
    return this.#as(actor, async (tx) => {
      const role = await effectiveRole(tx, { type: 'files.node', id: nodeId });
      if (!role) throw new HttpError(404, 'Not Found');
      if (!roleAllows(role, 'edit')) throw new HttpError(401, 'This person can’t change the file');
    });
  }

  /**
   * PutFile: saves a new version. With a lock held, the request's lock must
   * match. Collabora also sends the LastModifiedTime it loaded
   * (X-COOL-WOPI-Timestamp): a newer save in between is a conflict.
   */
  async putFile(
    actor: OfficeActor,
    nodeId: string,
    body: Readable,
    headers: { lock?: string; coolTimestamp?: string; size?: number },
  ) {
    await this.#canEdit(actor, nodeId);
    const held = await this.#currentLock(nodeId);
    if (held && held !== headers.lock) throw new LockMismatchError(held);
    if (!held && headers.lock) throw new LockMismatchError('');
    let expectedVersionId: string | undefined;
    if (headers.coolTimestamp) {
      const info = await this.checkFileInfo(actor, nodeId);
      if (info.LastModifiedTime !== headers.coolTimestamp) {
        throw Object.assign(new HttpError(409, 'Document changed since it was opened'), {
          cool: 1010,
        });
      }
      expectedVersionId = info.Version === 'empty' ? undefined : info.Version;
    }
    const { version } = await this.#files.saveVersion(
      'userId' in actor ? actor.userId : { linkId: actor.linkId },
      nodeId,
      body,
      {
        ...(expectedVersionId && { expectedVersionId }),
        ...(headers.size !== undefined && { expectedSize: headers.size }),
      },
    );
    return { version: version.id, lastModified: version.createdAt.toISOString() };
  }

  /** LOCK / REFRESH_LOCK / UNLOCK / GET_LOCK, with WOPI's semantics. */
  async lock(
    actor: OfficeActor,
    nodeId: string,
    op: 'LOCK' | 'REFRESH_LOCK' | 'UNLOCK' | 'GET_LOCK',
    lock: string | undefined,
    oldLock?: string,
  ): Promise<string> {
    if (op === 'GET_LOCK') {
      await this.checkFileInfo(actor, nodeId); // access check
      return this.#currentLock(nodeId);
    }
    await this.#canEdit(actor, nodeId);
    if (!lock || lock.length > MAX_LOCK)
      throw new HttpError(400, 'Missing or too long X-WOPI-Lock');
    const held = await this.#currentLock(nodeId);
    const expiresAt = new Date(Date.now() + LOCK_MINUTES * 60_000);
    const set = (value: string) =>
      withSystem(this.#db, (tx) =>
        tx
          .insert(schema.wopiLocks)
          .values({
            nodeId,
            lock: value,
            expiresAt,
            createdBy: 'userId' in actor ? actor.userId : null,
          })
          .onConflictDoUpdate({ target: schema.wopiLocks.nodeId, set: { lock: value, expiresAt } }),
      );
    switch (op) {
      case 'LOCK':
        if (oldLock !== undefined) {
          // UnlockAndRelock
          if (held !== oldLock) throw new LockMismatchError(held);
          await set(lock);
          return lock;
        }
        if (held && held !== lock) throw new LockMismatchError(held);
        await set(lock);
        return lock;
      case 'REFRESH_LOCK':
        if (held !== lock) throw new LockMismatchError(held);
        await set(lock);
        return lock;
      case 'UNLOCK':
        if (held !== lock) throw new LockMismatchError(held);
        await withSystem(this.#db, (tx) =>
          tx.delete(schema.wopiLocks).where(eq(schema.wopiLocks.nodeId, nodeId)),
        );
        return '';
    }
  }

  /** RENAME_FILE: the office server sends the new name without its extension. */
  async rename(actor: OfficeActor, nodeId: string, requested: string, lock?: string) {
    if (!('userId' in actor)) throw new HttpError(401, 'Links can’t rename files');
    await this.#canEdit(actor, nodeId);
    const held = await this.#currentLock(nodeId);
    if (held && held !== lock) throw new LockMismatchError(held);
    const info = await this.checkFileInfo(actor, nodeId);
    const ext = fileExt(info.BaseFileName);
    const name = `${requested.trim()}${ext ? `.${ext}` : ''}`;
    const node = await this.#files.rename(actor.userId, nodeId, name);
    return { Name: node.name.replace(/\.[^.]+$/, '') };
  }

  /**
   * PUT_RELATIVE ("Save as" / export): a new file next to this one. A
   * suggested target may be renamed to avoid a clash; a relative target
   * fails if it exists, unless overwriting is asked for.
   */
  async putRelative(
    actor: OfficeActor,
    nodeId: string,
    body: Readable,
    target: { suggested?: string; relative?: string; overwrite?: boolean },
  ) {
    if (!('userId' in actor)) throw new HttpError(501, 'Not supported for links');
    const s = await this.settings();
    const info = await this.checkFileInfo(actor, nodeId);
    const node = await this.#as(actor, async (tx) => {
      const [n] = await tx.select().from(schema.nodes).where(eq(schema.nodes.id, nodeId));
      return n!;
    });
    let name: string;
    if (target.suggested) {
      // ".pdf" means "same name, this extension".
      name = target.suggested.startsWith('.')
        ? info.BaseFileName.replace(/\.[^.]+$/, '') + target.suggested
        : target.suggested;
    } else if (target.relative) {
      name = target.relative;
    } else {
      throw new HttpError(400, 'Missing X-WOPI-SuggestedTarget or X-WOPI-RelativeTarget');
    }
    const created = await this.#files.upload(actor.userId, {
      spaceId: node.spaceId,
      parentId: node.parentId,
      name,
      body,
      onConflict: target.suggested ? 'rename' : target.overwrite ? 'version' : 'fail',
    });
    const { token } = this.issueToken(actor, created.node.id);
    const url = `${s ? this.#wopiBase(s) : this.#publicUrl}/api/v1/wopi/files/${created.node.id}?access_token=${encodeURIComponent(token)}`;
    return { Name: created.node.name, Url: url };
  }
}
