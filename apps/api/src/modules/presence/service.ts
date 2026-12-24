import { schema, withPrincipal, withSystem, type Availability, type Database } from '@keepbox/db';
import { sql } from 'drizzle-orm';
import { PRESENCE_STALE_SECONDS } from '../realtime/hub.ts';

/** How someone appears to others. */
export type Shown = 'online' | 'away' | 'dnd' | 'offline';

export interface MyStatus {
  availability: Availability;
  message: string | null;
  clearAt: string | null;
  /** How others see you right now. */
  shown: Shown;
}

export interface PersonStatus {
  id: string;
  name: string;
  shown: Shown;
  message: string | null;
}

/**
 * How each person appears: invisible (or no open tab) is offline; do not
 * disturb wins; away when chosen or when every open tab is idle. An expired
 * status counts as automatic, with no message.
 */
const SHOWN = sql<Shown>`case
  when coalesce(s.availability, 'auto') = 'invisible' and (s.clear_at is null or s.clear_at > now()) then 'offline'
  when l.user_id is null then 'offline'
  when s.availability = 'dnd' and (s.clear_at is null or s.clear_at > now()) then 'dnd'
  when (s.availability = 'away' and (s.clear_at is null or s.clear_at > now())) or l.idle then 'away'
  else 'online' end`;
const MESSAGE = sql<
  string | null
>`case when s.clear_at is null or s.clear_at > now() then s.message end`;
const LIVE = sql`(select c.user_id, bool_and(c.idle) as idle from presence.connections c
  where c.seen_at > now() - make_interval(secs => ${PRESENCE_STALE_SECONDS})
  group by c.user_id)`;

/** Personal status and who's online (CLOUD-50). */
export class PresenceService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async mine(userId: string): Promise<MyStatus> {
    const [row] = await withSystem(this.#db, (tx) =>
      tx.execute<{
        availability: Availability | null;
        message: string | null;
        clear_at: Date | null;
        shown: Shown;
      }>(sql`
        select s.availability, s.message, s.clear_at, ${SHOWN} as shown
        from identity.users u
        left join presence.statuses s on s.user_id = u.id
        left join ${LIVE} l on l.user_id = u.id
        where u.id = ${userId}::uuid`),
    );
    const expired = row?.clear_at ? new Date(row.clear_at).getTime() <= Date.now() : false;
    return {
      availability: expired ? 'auto' : (row?.availability ?? 'auto'),
      message: expired ? null : (row?.message ?? null),
      clearAt: expired || !row?.clear_at ? null : new Date(row.clear_at).toISOString(),
      shown: row?.shown ?? 'offline',
    };
  }

  async set(
    userId: string,
    status: { availability: Availability; message: string | null; clearAt: Date | null },
  ): Promise<MyStatus> {
    const message = status.message?.trim() || null;
    await withPrincipal(this.#db, userId, (tx) =>
      tx
        .insert(schema.userStatuses)
        .values({ userId, ...status, message })
        .onConflictDoUpdate({
          target: schema.userStatuses.userId,
          set: { ...status, message, updatedAt: sql`now()` },
        }),
    );
    return this.mine(userId);
  }

  /** How these people appear (for pickers and member lists). */
  async of(ids: string[]): Promise<PersonStatus[]> {
    if (ids.length === 0) return [];
    return withSystem(this.#db, async (tx) =>
      (
        await tx.execute<{ id: string; name: string; shown: Shown; message: string | null }>(sql`
          select u.id, u.display_name as name, ${SHOWN} as shown, ${MESSAGE} as message
          from identity.users u
          left join presence.statuses s on s.user_id = u.id
          left join ${LIVE} l on l.user_id = u.id
          where u.id = any(${`{${ids.join(',')}}`}::uuid[]) and u.status = 'active'`)
      ).map((r) => ({ id: r.id, name: r.name, shown: r.shown, message: r.message })),
    );
  }

  /**
   * Everyone else with a tab on this view right now (the caller must be able
   * to follow it; the route checks). Invisible people aren't listed.
   */
  async here(viewerId: string, topic: string): Promise<PersonStatus[]> {
    return withSystem(this.#db, async (tx) =>
      (
        await tx.execute<{ id: string; name: string; shown: Shown; message: string | null }>(sql`
          select u.id, u.display_name as name, ${SHOWN} as shown, ${MESSAGE} as message
          from identity.users u
          join (select c.user_id, bool_and(c.idle) as idle from presence.connections c
                where c.topic = ${topic}
                  and c.seen_at > now() - make_interval(secs => ${PRESENCE_STALE_SECONDS})
                group by c.user_id) l on l.user_id = u.id
          left join presence.statuses s on s.user_id = u.id
          where u.id <> ${viewerId}::uuid and u.status = 'active'
          order by u.display_name`)
      )
        .filter((r) => r.shown !== 'offline')
        .map((r) => ({ id: r.id, name: r.name, shown: r.shown, message: r.message })),
    );
  }
}
