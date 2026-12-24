import { z } from 'zod';
import { SCOPE_NAMES } from './scopes.ts';

/**
 * Extension manifests, version 1 (CLOUD-55, ADR-0039). An extension is a web
 * app on its own origin; its manifest says what it adds to Keepbox and which
 * scopes it needs. Fields are only ever added in version 1.
 */
const Id = z
  .string()
  .regex(/^[a-z0-9-]{1,40}$/, 'Use lowercase letters, digits and dashes (up to 40)');
/** Relative to the manifest, and on the manifest's origin (checked on install). */
const Url = z.string().min(1).max(2000);
const AppliesTo = z.enum(['files', 'folders', 'both']).default('files');

export const ExtensionManifestSchema = z.object({
  manifestVersion: z.literal(1),
  /** Reverse-domain, unique per installation, e.g. "com.example.markdown". */
  id: z
    .string()
    .regex(/^[a-z0-9]+(\.[a-z0-9-]+)+$/, 'Use a reverse-domain id, like com.example.markdown')
    .max(100),
  name: z.string().trim().min(1).max(60),
  version: z.string().trim().min(1).max(30),
  description: z.string().trim().max(500).default(''),
  publisher: z
    .object({ name: z.string().trim().min(1).max(100), url: z.url().optional() })
    .optional(),
  /** What it may do with a person's account, once they allow it. Never `admin`. */
  scopes: z
    .array(z.enum(SCOPE_NAMES.filter((s) => s !== 'admin') as [string, ...string[]]))
    .max(SCOPE_NAMES.length)
    .default([]),
  contributes: z
    .object({
      /** "Open with …" for matching files: shown full screen. */
      fileHandlers: z
        .array(
          z.object({
            id: Id,
            title: z.string().trim().min(1).max(60),
            /** Lowercase, without the dot. */
            extensions: z
              .array(z.string().regex(/^[a-z0-9]{1,10}$/))
              .max(50)
              .default([]),
            mimeTypes: z.array(z.string().max(100)).max(50).default([]),
            url: Url,
          }),
        )
        .max(10)
        .default([]),
      /** Entries in the item menu: opened in a dialog with the chosen items. */
      itemActions: z
        .array(
          z.object({
            id: Id,
            title: z.string().trim().min(1).max(60),
            appliesTo: AppliesTo,
            /** Offered for several selected items at once. */
            multiple: z.boolean().default(false),
            url: Url,
          }),
        )
        .max(10)
        .default([]),
      /** Tabs in an item's details sidebar. */
      sidebarPanels: z
        .array(
          z.object({
            id: Id,
            title: z.string().trim().min(1).max(30),
            appliesTo: AppliesTo,
            url: Url,
          }),
        )
        .max(5)
        .default([]),
    })
    .default({ fileHandlers: [], itemActions: [], sidebarPanels: [] }),
});
export type ExtensionManifest = z.infer<typeof ExtensionManifestSchema>;

/** What the web app gets: enabled extensions with absolute URLs. */
export interface ExtensionContribution {
  extensionId: string;
  extensionName: string;
  origin: string;
  kind: 'fileHandler' | 'itemAction' | 'sidebarPanel';
  id: string;
  title: string;
  url: string;
  appliesTo: 'files' | 'folders' | 'both';
  multiple: boolean;
  extensions: string[];
  mimeTypes: string[];
}

/** The host ↔ extension message protocol (SDK v1). Every message has `cloud: 1`. */
export type HostMessage =
  | { cloud: 1; type: 'context'; context: ExtensionContext }
  | { cloud: 1; type: 'response'; id: number; result?: unknown; error?: string };
export type ExtensionMessage =
  | { cloud: 1; type: 'ready' }
  | {
      cloud: 1;
      type: 'request';
      id: number;
      method: 'getToken' | 'close' | 'toast' | 'refresh';
      params?: unknown;
    };

export interface ExtensionContext {
  extension: { id: string; name: string };
  contribution: { kind: ExtensionContribution['kind']; id: string };
  items: {
    id: string;
    name: string;
    kind: 'file' | 'folder';
    mimeType: string | null;
    size: number | null;
    spaceId: string;
    parentId: string | null;
  }[];
  user: { id: string; name: string };
  theme: 'light' | 'dark';
  /** Call it with `Authorization: Bearer <getToken()>`. */
  apiBaseUrl: string;
  sdkVersion: 1;
}
