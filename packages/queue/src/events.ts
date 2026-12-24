import { schema, type Tx } from '@keepbox/db';
import { z } from 'zod';

/**
 * Versioned domain events (ADR-0006). A breaking payload change gets a new
 * version (`@v2`) alongside the old one, never an in-place edit.
 */
export const eventCatalog = {
  'files.version.created@v1': z.object({
    versionId: z.uuid(),
    nodeId: z.uuid(),
    spaceId: z.uuid(),
    mimeType: z.string().nullable(),
  }),
  /** Something was recorded in the activity feed (CLOUD-49); webhooks deliver it (CLOUD-53). */
  'activity.recorded@v1': z.object({ activityId: z.uuid(), count: z.number().int() }),
  /** "Extract here" on a zip (CLOUD-51): the worker unpacks it. */
  'files.extract.requested@v1': z.object({ jobId: z.uuid() }),
  'media.asset.created@v1': z.object({
    assetId: z.uuid(),
    spaceId: z.uuid(),
    sourceVersionId: z.uuid().nullable(),
  }),
  /**
   * Read an asset's metadata again: an XMP sidecar arrived or changed, or an
   * administrator asked for a re-scan (CLOUD-23).
   */
  'media.metadata.refresh@v1': z.object({
    assetId: z.uuid(),
    reason: z.enum(['sidecar', 'rescan']),
  }),
  /** Render an asset's thumbnails, previews and playable video (CLOUD-24). */
  'media.derivatives.requested@v1': z.object({
    assetId: z.uuid(),
    /** Re-render even if current renditions exist (recipe change, manual request). */
    force: z.boolean().default(false),
  }),
  /**
   * Make a video's streamable copy, after its poster and thumbnail: slow, so
   * on its own queue, one at a time, never holding up photo previews.
   */
  'media.video.requested@v1': z.object({
    assetId: z.uuid(),
    force: z.boolean().default(false),
  }),
  /** Compute one item's near-duplicate fingerprint from its thumbnail (CLOUD-26 backfill). */
  'media.fingerprint.requested@v1': z.object({ assetId: z.uuid() }),
  /** Queue fingerprints for a library's items that have none, in batches after `after`. */
  'media.fingerprints.scan@v1': z.object({ spaceId: z.uuid(), after: z.uuid().optional() }),
  /** Look for faces in one library item (CLOUD-44). Published after its previews exist. */
  'media.faces.requested@v1': z.object({ assetId: z.uuid() }),
  /** Group a library's faces into people (debounced: skipped if already grouped since). */
  'media.people.regroup@v1': z.object({ spaceId: z.uuid() }),
  /** Face recognition was switched on for a library: look at everything already there. */
  'media.faces.scan@v1': z.object({ spaceId: z.uuid() }),
  /**
   * Someone's access to a resource or space changed (grant, revoke, membership).
   * Previews and realtime sessions re-check access when they see it.
   */
  'authz.access.changed@v1': z.object({
    resourceType: z.string(),
    resourceId: z.uuid(),
    principalId: z.uuid(),
  }),
  /**
   * Someone was given access: a share with a person or group, or a team-space
   * membership (`resourceType` 'authz.space'). `isNew` is false for a change
   * of role on existing access (CLOUD-48 notifies only new access).
   */
  'authz.access.granted@v1': z.object({
    resourceType: z.string(),
    resourceId: z.uuid(),
    principalType: z.enum(['user', 'group']),
    principalId: z.uuid(),
    role: z.string(),
    isNew: z.boolean(),
  }),
  /** Files arrived through a public upload link (CLOUD-48 tells the link's creator). */
  'sharing.link.uploaded@v1': z.object({
    linkId: z.uuid(),
    createdBy: z.uuid(),
    folderId: z.uuid(),
    nodeId: z.uuid(),
    name: z.string(),
  }),
  /** The office server stopped answering, or answers again (admins are told). */
  'admin.office.health@v1': z.object({
    ok: z.boolean(),
    message: z.string().nullable(),
  }),
  /**
   * A comment was posted or edited (CLOUD-47). `mentions` lists only people
   * newly mentioned (all of them for a new comment), who can all see the item.
   */
  'comments.comment.posted@v1': z.object({
    commentId: z.uuid(),
    resourceType: z.enum(['files.node', 'media.asset', 'media.album', 'pages.page']),
    resourceId: z.uuid(),
    authorId: z.uuid(),
    mentions: z.array(z.uuid()),
    edited: z.boolean(),
  }),
  'authz.group.membership.changed@v1': z.object({
    groupId: z.uuid(),
    userId: z.uuid(),
  }),
} as const;

export type EventType = keyof typeof eventCatalog;
export type EventPayload<T extends EventType> = z.infer<(typeof eventCatalog)[T]>;

/** What travels on the queue: the outbox row, minus delivery bookkeeping. */
export interface EventEnvelope<T extends EventType = EventType> {
  eventId: string;
  type: T;
  payload: EventPayload<T>;
  actorId: string | null;
  occurredAt: string;
}

/**
 * Records a domain event in the caller's transaction. It is delivered only if
 * the transaction commits, and it is never lost if the process dies afterwards.
 */
export async function publishEvent<T extends EventType>(
  tx: Tx,
  type: T,
  payload: EventPayload<T>,
  options: { actorId?: string | null } = {},
): Promise<string> {
  const parsed = eventCatalog[type].parse(payload);
  const [row] = await tx
    .insert(schema.outbox)
    .values({ type, payload: parsed, actorId: options.actorId ?? null })
    .returning({ id: schema.outbox.id });
  if (!row) throw new Error('outbox insert returned nothing');
  return row.id;
}
