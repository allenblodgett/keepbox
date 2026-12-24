/**
 * What an access token may do (CLOUD-52, ADR-0035). A `:write` scope includes
 * its `:read`. Tokens never reach account security (passwords, two-step,
 * sessions, tokens): those need a person signed in.
 */
export const SCOPES = {
  'files:read': 'Read files and folders',
  'files:write': 'Upload, change, move and delete files and folders',
  'photos:read': 'See photos, videos, albums and people',
  'photos:write': 'Upload and organise photos and albums',
  sharing: 'See and change who things are shared with, and public links',
  'comments:read': 'Read comments',
  'comments:write': 'Write comments',
  'activity:read': 'Read the activity feed',
  notifications: 'Read and manage notifications',
  webhooks: 'Create and manage your webhooks',
  admin: 'Administer the installation (administrators only)',
} as const;

export type Scope = keyof typeof SCOPES;
export const SCOPE_NAMES = Object.keys(SCOPES) as Scope[];
