import { ROLES, type Role } from '@keepbox/db';

/**
 * The permission matrix (ADR-0015): every action names the weakest role that
 * may perform it. Roles are cumulative: viewer < commenter < editor < owner.
 * Space roles and resource grants use the same scale, and a user's effective
 * role on a resource is the strongest one that applies.
 */
export const ACTIONS = {
  // Reading
  view: 'viewer', // see it exists, its name and metadata
  download: 'viewer',
  preview: 'viewer', // thumbnails, previews, transcodes
  // Discussing
  comment: 'commenter',
  // Changing content
  edit: 'editor', // change contents; join a realtime editing session
  upload: 'editor', // add files / new versions inside a folder
  rename: 'editor',
  move: 'editor',
  trash: 'editor', // recoverable delete
  restore: 'editor',
  // Sharing
  share: 'editor', // grant others access, never above your own role
  list_access: 'editor', // see who has access
  // Ownership
  manage_access: 'owner', // change or revoke anyone's access, grant owner
  delete_permanently: 'owner',
  manage_members: 'owner', // team-space membership
} as const satisfies Record<string, Role>;

export type Action = keyof typeof ACTIONS;

export const roleRank = (role: Role | null | undefined): number =>
  role ? ROLES.indexOf(role) + 1 : 0;

export const roleAllows = (role: Role | null, action: Action): boolean =>
  roleRank(role) >= roleRank(ACTIONS[action]);

/** Resource types the engine understands; content types match grant resource types. */
export const RESOURCE_TYPES = [
  'files.node',
  'media.asset',
  'media.album',
  'documents.document',
  'pages.page',
  'authz.space',
] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];
/** Pages follow their space's roles: there are no grants on a single page (ADR-0045). */
export type GrantableType = Exclude<ResourceType, 'authz.space' | 'pages.page'>;

export interface ResourceRef {
  type: ResourceType;
  id: string;
}
