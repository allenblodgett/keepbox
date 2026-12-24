/**
 * The public webhook event catalog, version 1 (CLOUD-53, ADR-0036). Types
 * are only ever added; payloads only gain fields.
 */
export const WEBHOOK_EVENTS = {
  'file.created': 'A file or folder was created (or uploaded through a public link)',
  'file.updated': 'A file got a new version',
  'file.renamed': 'A file or folder was renamed',
  'file.moved': 'A file or folder was moved',
  'file.trashed': 'A file or folder was moved to the trash',
  'file.restored': 'A file or folder was restored from the trash',
  'file.deleted': 'A file or folder was deleted for good',
  'file.shared': 'A file or folder was shared with a person or group',
  'file.unshared': 'Sharing a file or folder with a person or group stopped',
  'file.link_created': 'A public link to a file or folder was created',
  'comment.created': 'Someone commented on a file or folder',
  'photo.added': 'A photo or video was added to a photo library',
  ping: 'A test event (sent from the webhook’s settings)',
} as const;

export type WebhookEventType = keyof typeof WEBHOOK_EVENTS;
export const WEBHOOK_EVENT_TYPES = Object.keys(WEBHOOK_EVENTS) as WebhookEventType[];

/** Activity actions (ADR-0029) as webhook event types. */
export const ACTIVITY_EVENT: Record<string, WebhookEventType> = {
  created: 'file.created',
  updated: 'file.updated',
  renamed: 'file.renamed',
  moved: 'file.moved',
  trashed: 'file.trashed',
  restored: 'file.restored',
  deleted: 'file.deleted',
  shared: 'file.shared',
  unshared: 'file.unshared',
  link_created: 'file.link_created',
  commented: 'comment.created',
};
