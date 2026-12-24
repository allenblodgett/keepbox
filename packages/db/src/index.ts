import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import * as schema from './schema/index.ts';

export { schema };
export {
  DEPROVISION_MODES,
  GROUP_SYNC_MODES,
  type GroupSyncMode,
  AVAILABILITIES,
  type Availability,
  ACTIVITY_ACTIONS,
  type ActivityAction,
  COMMENTABLE_TYPES,
  EMAIL_FREQUENCIES,
  NOTIFICATION_TYPES,
  type EmailFrequency,
  type NotificationType,
  type CommentableType,
  EMPTY_PAGE,
  type PageDoc,
  LINK_SCOPES,
  MAIL_PROVIDERS,
  POOL_PROVIDERS,
  ROLES,
  type LinkScope,
  type OfficeDiscovery,
  type Role,
} from './schema/index.ts';
export {
  assertRowSecurityEnforced,
  elevated,
  UnsafeDatabaseRoleError,
  withLink,
  withPrincipal,
  withSystem,
  type Tx,
} from './access.ts';
export type Database = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  db: Database;
  /**
   * LISTENs on a Postgres channel on a dedicated connection (ADR-0026).
   * `onListen` runs on every (re)connect, so callers can resync whatever they
   * may have missed while the connection was down.
   */
  listen: Listen;
  close: () => Promise<void>;
}

export type Listen = (
  channel: string,
  onNotify: (payload: string) => void,
  onListen?: () => void,
) => Promise<{ unlisten: () => Promise<void> }>;

export function createDb(url: string, options: { max?: number } = {}): DbHandle {
  const client = postgres(url, { max: options.max ?? 10 });
  return {
    db: drizzle(client, { schema }),
    listen: async (channel, onNotify, onListen) => {
      const sub = await client.listen(channel, onNotify, onListen);
      return { unlisten: () => sub.unlisten() };
    },
    close: () => client.end({ timeout: 5 }),
  };
}

export async function ping(db: Database): Promise<void> {
  await db.execute(sql`select 1`);
}

export interface InstanceInfo {
  instanceId: string;
  name: string;
}

/** Returns this installation's identity, creating it on first boot. */
export async function getOrCreateInstance(db: Database, name: string): Promise<InstanceInfo> {
  await db.insert(schema.instance).values({ name }).onConflictDoNothing();
  const [row] = await db
    .select({ instanceId: schema.instance.instanceId, name: schema.instance.name })
    .from(schema.instance)
    .limit(1);
  if (!row) throw new Error('admin.instance row missing after insert');
  return row;
}
