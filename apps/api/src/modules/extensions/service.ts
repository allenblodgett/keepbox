import {
  ExtensionManifestSchema,
  type ExtensionContribution,
  type ExtensionManifest,
} from '@keepbox/contracts';
import { schema, withSystem, type Database } from '@keepbox/db';
import { fetchJson, TargetError } from '@keepbox/webhooks';
import { eq } from 'drizzle-orm';
import { HttpError } from '../../http-error.ts';
import type { OAuthService } from '../identity/oauth.ts';

/**
 * Extensions (CLOUD-55, ADR-0039): web apps on their own origin that add
 * "Open with…" handlers, item actions and sidebar panels. Administrators
 * install them from a manifest URL; each person approves an extension's
 * scopes once, and the web app hands it short-lived tokens.
 */

export interface Preview {
  manifest: ExtensionManifest;
  manifestUrl: string;
  origin: string;
  contributions: ExtensionContribution[];
}

type Row = typeof schema.extensions.$inferSelect;

export class ExtensionService {
  readonly #db: Database;
  readonly #oauth: OAuthService;
  readonly #publicOrigin: string;

  constructor(db: Database, oauth: OAuthService, publicUrl: string) {
    this.#db = db;
    this.#oauth = oauth;
    this.#publicOrigin = new URL(publicUrl).origin;
  }

  /** Fetches and checks a manifest, for the administrator to review. */
  async preview(manifestUrl: string, allowPrivate: boolean): Promise<Preview> {
    let raw: unknown;
    try {
      raw = await fetchJson(manifestUrl, { allowPrivate });
    } catch (err) {
      if (err instanceof TargetError)
        throw new HttpError(400, `Couldn’t fetch the manifest: ${err.message}`);
      throw new HttpError(400, `Couldn’t fetch the manifest: ${(err as Error).message}`);
    }
    const parsed = ExtensionManifestSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0]!;
      throw new HttpError(
        400,
        `The manifest isn’t valid: ${issue.path.join('.') || 'manifest'}: ${issue.message}`,
      );
    }
    const origin = new URL(manifestUrl).origin;
    // Same origin as Keepbox would let its frames act as the person (cookies, storage).
    if (origin === this.#publicOrigin)
      throw new HttpError(400, 'Extensions must be served from their own origin, not Keepbox’s');
    return {
      manifest: parsed.data,
      manifestUrl,
      origin,
      contributions: contributionsOf(parsed.data, manifestUrl, origin),
    };
  }

  async install(adminId: string, manifestUrl: string, allowPrivate: boolean) {
    const p = await this.preview(manifestUrl, allowPrivate);
    const [existing] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.extensions).where(eq(schema.extensions.extensionId, p.manifest.id)),
    );
    if (existing)
      throw new HttpError(409, `“${p.manifest.name}” is already installed; update it instead`);
    const client = await this.#oauth.createExtensionClient(
      adminId,
      p.manifest.name,
      p.manifest.publisher?.url ?? null,
    );
    const [row] = await withSystem(this.#db, async (tx) => {
      const rows = await tx
        .insert(schema.extensions)
        .values({
          extensionId: p.manifest.id,
          manifestUrl,
          origin: p.origin,
          manifest: p.manifest,
          version: p.manifest.version,
          allowPrivate,
          oauthClientId: client.id,
          installedBy: adminId,
        })
        .returning();
      await this.#audit(tx, adminId, 'extension.installed', rows[0]!, {
        version: p.manifest.version,
        scopes: p.manifest.scopes,
      });
      return rows;
    });
    return row!;
  }

  async list() {
    const rows = await withSystem(this.#db, (tx) =>
      tx
        .select({ ext: schema.extensions, client: schema.oauthClients })
        .from(schema.extensions)
        .innerJoin(schema.oauthClients, eq(schema.oauthClients.id, schema.extensions.oauthClientId))
        .orderBy(schema.extensions.createdAt),
    );
    return rows.map(({ ext }) => ({
      ...ext,
      manifest: ext.manifest as unknown as ExtensionManifest,
    }));
  }

  /** Turning one off ends its access for everyone; they approve it again when it's back. */
  async setEnabled(adminId: string, id: string, enabled: boolean) {
    const ext = await this.#get(id);
    await this.#oauth.setClientDisabled(adminId, ext.oauthClientId, !enabled);
    await withSystem(this.#db, async (tx) => {
      await tx
        .update(schema.extensions)
        .set({ enabled, updatedAt: new Date() })
        .where(eq(schema.extensions.id, id));
      await this.#audit(tx, adminId, enabled ? 'extension.enabled' : 'extension.disabled', ext, {});
    });
  }

  /**
   * Fetches the manifest again and applies it. If it now asks for more,
   * people's approvals end and each person is asked again.
   */
  async update(adminId: string, id: string) {
    const ext = await this.#get(id);
    const p = await this.preview(ext.manifestUrl, ext.allowPrivate);
    if (p.manifest.id !== ext.extensionId)
      throw new HttpError(
        400,
        `The manifest now describes “${p.manifest.id}”, not “${ext.extensionId}”`,
      );
    const before = (ext.manifest as unknown as ExtensionManifest).scopes;
    const added = p.manifest.scopes.filter((s) => !before.includes(s));
    if (added.length)
      await this.#oauth.revokeClientGrants(ext.oauthClientId, 'extension_scopes_changed');
    await withSystem(this.#db, async (tx) => {
      await tx
        .update(schema.extensions)
        .set({
          manifest: p.manifest,
          version: p.manifest.version,
          updatedAt: new Date(),
        })
        .where(eq(schema.extensions.id, id));
      await tx
        .update(schema.oauthClients)
        .set({ name: p.manifest.name })
        .where(eq(schema.oauthClients.id, ext.oauthClientId));
      await this.#audit(tx, adminId, 'extension.updated', ext, {
        from: ext.version,
        to: p.manifest.version,
        addedScopes: added,
      });
    });
    return { version: p.manifest.version, addedScopes: added };
  }

  /** Removes it, and with its client every approval and token. */
  async uninstall(adminId: string, id: string) {
    const ext = await this.#get(id);
    await this.#oauth.deleteClient(adminId, ext.oauthClientId);
    await withSystem(this.#db, (tx) => this.#audit(tx, adminId, 'extension.uninstalled', ext, {}));
  }

  // ---- for people ---------------------------------------------------------------------

  /** Everything enabled extensions add to the web app. */
  async contributions(): Promise<ExtensionContribution[]> {
    const rows = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.extensions).where(eq(schema.extensions.enabled, true)),
    );
    return rows.flatMap((r) =>
      contributionsOf(r.manifest as unknown as ExtensionManifest, r.manifestUrl, r.origin, r.id),
    );
  }

  /** A token for the person, or what they need to approve first. */
  async token(userId: string, id: string) {
    const { ext, client } = await this.#enabled(id);
    const manifest = ext.manifest as unknown as ExtensionManifest;
    const grant = await this.#oauth.findGrant(userId, client.id, manifest.scopes);
    if (!grant)
      return { consentRequired: true as const, scopes: manifest.scopes, name: manifest.name };
    return {
      consentRequired: false as const,
      ...(await this.#oauth.issueAccessToken(client, grant)),
    };
  }

  async consent(userId: string, id: string) {
    const { ext, client } = await this.#enabled(id);
    const manifest = ext.manifest as unknown as ExtensionManifest;
    const grant = await this.#oauth.createGrant(userId, client, manifest.scopes);
    return this.#oauth.issueAccessToken(client, grant);
  }

  async #enabled(id: string) {
    const [row] = await withSystem(this.#db, (tx) =>
      tx
        .select({ ext: schema.extensions, client: schema.oauthClients })
        .from(schema.extensions)
        .innerJoin(schema.oauthClients, eq(schema.oauthClients.id, schema.extensions.oauthClientId))
        .where(eq(schema.extensions.id, id)),
    );
    if (!row || !row.ext.enabled || row.client.disabled)
      throw new HttpError(404, 'This extension isn’t available');
    return row;
  }

  async #get(id: string): Promise<Row> {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.select().from(schema.extensions).where(eq(schema.extensions.id, id)),
    );
    if (!row) throw new HttpError(404, 'Not Found');
    return row;
  }

  #audit(
    tx: Parameters<Parameters<typeof withSystem>[1]>[0],
    adminId: string,
    action: string,
    ext: Row,
    details: Record<string, unknown>,
  ) {
    return tx.insert(schema.auditEvents).values({
      action,
      actorUserId: adminId,
      resourceType: 'identity.extension',
      resourceId: ext.id,
      details: { extensionId: ext.extensionId, ...details },
    });
  }
}

/** Contribution URLs resolve against the manifest and must stay on its origin. */
export function contributionsOf(
  m: ExtensionManifest,
  manifestUrl: string,
  origin: string,
  installedId = '',
): ExtensionContribution[] {
  const resolve = (u: string) => {
    let url: URL;
    try {
      url = new URL(u, manifestUrl);
    } catch {
      throw new HttpError(400, `“${u}” isn’t a valid address`);
    }
    if (url.origin !== origin)
      throw new HttpError(400, `“${u}” must be on the extension’s own origin (${origin})`);
    return url.toString();
  };
  const base = { extensionId: installedId, extensionName: m.name, origin };
  return [
    ...m.contributes.fileHandlers.map((c) => ({
      ...base,
      kind: 'fileHandler' as const,
      id: c.id,
      title: c.title,
      url: resolve(c.url),
      appliesTo: 'files' as const,
      multiple: false,
      extensions: c.extensions,
      mimeTypes: c.mimeTypes,
    })),
    ...m.contributes.itemActions.map((c) => ({
      ...base,
      kind: 'itemAction' as const,
      id: c.id,
      title: c.title,
      url: resolve(c.url),
      appliesTo: c.appliesTo,
      multiple: c.multiple,
      extensions: [],
      mimeTypes: [],
    })),
    ...m.contributes.sidebarPanels.map((c) => ({
      ...base,
      kind: 'sidebarPanel' as const,
      id: c.id,
      title: c.title,
      url: resolve(c.url),
      appliesTo: c.appliesTo,
      multiple: false,
      extensions: [],
      mimeTypes: [],
    })),
  ];
}
