import type { NotificationType } from '@keepbox/db';

/** Whether each kind of notification shows in the app and goes by email, unless the person chose otherwise. */
export const NOTIFICATION_DEFAULTS: Record<NotificationType, { app: boolean; email: boolean }> = {
  'comment.mention': { app: true, email: true },
  'comment.reply': { app: true, email: false },
  'share.received': { app: true, email: true },
  'link.upload': { app: true, email: false },
  'quota.warning': { app: true, email: true },
  'admin.alert': { app: true, email: true },
};

/** Settings page labels, in display order. */
export const NOTIFICATION_LABELS: Record<NotificationType, string> = {
  'comment.mention': 'Someone mentions you in a comment',
  'share.received': 'Something is shared with you, or you’re added to a team space',
  'comment.reply': 'New comments on things you created or discussed',
  'link.upload': 'Files are uploaded through your public links',
  'quota.warning': 'Your storage is almost full',
  'admin.alert': 'Problems administrators should know about',
};

export interface Describable {
  type: NotificationType;
  actorName: string | null;
  resourceType: string | null;
  resourceId: string | null;
  data: Record<string, unknown>;
  count: number;
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const quoted = (v: unknown) => `“${str(v) || 'an item'}”`;

/** One plain sentence: the same words in the bell and in emails. */
export function describe(n: Describable): string {
  const actor = n.actorName ?? 'Someone';
  const d = n.data;
  switch (n.type) {
    case 'comment.mention':
      return `${actor} mentioned you in a comment on ${quoted(d.name)}`;
    case 'comment.reply':
      return n.count > 1
        ? `${n.count} new comments on ${quoted(d.name)}`
        : `${actor} commented on ${quoted(d.name)}`;
    case 'share.received':
      if (n.resourceType === 'authz.space')
        return `${actor} added you to the team space ${quoted(d.name)}`;
      return d.group
        ? `${actor} shared ${quoted(d.name)} with ${str(d.group)}`
        : `${actor} shared ${quoted(d.name)} with you`;
    case 'link.upload':
      return n.count > 1
        ? `${n.count} files were uploaded to ${quoted(d.folderName)} through your link`
        : `${quoted(d.fileName)} was uploaded to ${quoted(d.folderName)} through your link`;
    case 'quota.warning':
      return d.full
        ? `${d.personal ? 'Your storage' : quoted(d.spaceName)} is full. New uploads will fail until space is freed.`
        : `${d.personal ? 'Your storage' : quoted(d.spaceName)} is ${String(d.percent)}% full`;
    case 'admin.alert':
      if (d.kind === 'office')
        return d.ok
          ? 'The office server is working again'
          : `The office server isn’t answering${d.message ? `: ${str(d.message)}` : ''}`;
      return str(d.message) || 'Something needs an administrator’s attention';
  }
}

/** Where opening the notification goes (a path in the web app). */
export function linkFor(n: Describable): string {
  const d = n.data;
  const id = n.resourceId;
  const comments = n.type === 'comment.mention' || n.type === 'comment.reply';
  switch (n.type) {
    case 'link.upload':
      return `/files?open=${str(d.folderId)}`;
    case 'quota.warning':
      return d.personal ? '/files' : `/files?space=${str(d.spaceId)}`;
    case 'admin.alert':
      return d.kind === 'office' ? '/admin/office' : '/admin/activity';
    default:
      break;
  }
  if (!id) return '/files';
  switch (n.resourceType) {
    case 'files.node':
      return `/files?open=${id}${comments ? '&panel=comments' : ''}`;
    case 'media.asset':
      return `/photos?open=${id}${comments ? '&info=1' : ''}`;
    case 'media.album':
      return `/photos/albums/${id}${comments ? '?comments=1' : ''}`;
    case 'pages.page':
      return `/pages?page=${id}${comments ? '&comments=1' : ''}`;
    case 'authz.space':
      return `/files?space=${id}`;
    default:
      return '/files';
  }
}
