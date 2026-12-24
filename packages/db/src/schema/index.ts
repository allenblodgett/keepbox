// One file per module-owned Postgres schema (ADR-0005).
export * from './admin.ts';
export * from './identity.ts';
export * from './authz.ts';
export * from './files.ts';
export * from './media.ts';
export * from './documents.ts';
export * from './pages.ts';
export * from './events.ts';
export * from './storage.ts';
export * from './sharing.ts';
export * from './comments.ts';
export * from './notifications.ts';
export * from './activity.ts';
export * from './presence.ts';
export * from './integrations.ts';
export { ROLES, type Role } from './_shared.ts';
