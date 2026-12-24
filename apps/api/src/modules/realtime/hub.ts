import { effectiveRole, type ResourceRef } from '@keepbox/authz';
import { schema, withPrincipal, withSystem, type Database, type Listen } from '@keepbox/db';
import type { Logger } from '@keepbox/logger';
import { and, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm';

/** The Postgres channel the change triggers notify on (migration 0027). */
export const REALTIME_CHANNEL = 'cloud_realtime';
export const MAX_TOPICS = 64;
export const MAX_CONNECTIONS_PER_USER = 16;

/** Where a connection's events go: an SSE response in production, an array in tests. */
export interface Sink {
  write: (chunk: string) => void;
  end: () => void;
}

interface Connection {
  id: string;
  userId: string;
  sessionId: string;
  sink: Sink;
  topics: Set<string>;
  pending: Set<string>;
  flushTimer: NodeJS.Timeout | undefined;
  /** The view this tab says it shows (CLOUD-50), one of its topics. */
  presence: string | null;
}

/** A connection whose heartbeat is older than this is gone (its API process died). */
export const PRESENCE_STALE_SECONDS = 90;

export interface HubOptions {
  /** Changes to one view within this window reach the client as one message. */
  coalesceMs?: number;
  heartbeatMs?: number;
  /** How often open streams are checked against session expiry. */
  sweepMs?: number;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const TOPIC_PATTERNS: [RegExp, (m: RegExpExecArray) => ResourceRef | 'self'][] = [
  [new RegExp(`^files:(${UUID}):root$`), (m) => ({ type: 'authz.space', id: m[1]! })],
  [new RegExp(`^files:${UUID}:(${UUID})$`), (m) => ({ type: 'files.node', id: m[1]! })],
  [new RegExp(`^node:(${UUID})$`), (m) => ({ type: 'files.node', id: m[1]! })],
  [new RegExp(`^trash:(${UUID})$`), (m) => ({ type: 'authz.space', id: m[1]! })],
  [new RegExp(`^library:(${UUID})$`), (m) => ({ type: 'authz.space', id: m[1]! })],
  [new RegExp(`^activity:(${UUID})$`), (m) => ({ type: 'authz.space', id: m[1]! })],
  [new RegExp(`^album:(${UUID})$`), (m) => ({ type: 'media.album', id: m[1]! })],
  [new RegExp(`^pages:(${UUID})$`), (m) => ({ type: 'authz.space', id: m[1]! })],
  [new RegExp(`^page:(${UUID})$`), (m) => ({ type: 'pages.page', id: m[1]! })],
  [
    new RegExp(`^comments:(files\\.node|media\\.asset|media\\.album|pages\\.page):(${UUID})$`),
    (m) => ({
      type: m[1] as 'files.node' | 'media.asset' | 'media.album' | 'pages.page',
      id: m[2]!,
    }),
  ],
  // Views of the caller's own data: what they contain is decided by row-level security.
  [/^shared$/, () => 'self'],
];

/** What a topic is about, or null when it isn't a topic at all. */
export function topicResource(topic: string): ResourceRef | 'self' | null {
  for (const [re, toRef] of TOPIC_PATTERNS) {
    const m = re.exec(topic);
    if (m) return toRef(m);
  }
  return null;
}

const frame = (event: string, data: unknown) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

/**
 * Fans database change hints out to open event streams (ADR-0026).
 *
 * - Messages say *which view* changed, never what changed: clients refetch
 *   through the normal API, so row-level security decides what they see.
 * - Topics are authorized when subscribed, and re-checked whenever any grant
 *   or membership changes; a topic that is no longer allowed is dropped and the
 *   client is told.
 * - Streams close as soon as their session ends, and are checked against
 *   session expiry periodically.
 * - Every instance LISTENs itself, so this works across any number of API
 *   processes. After the LISTEN connection drops and comes back, every client
 *   is told to resync, since hints may have been missed meanwhile.
 */
export class RealtimeHub {
  readonly #db: Database;
  readonly #listen: Listen | undefined;
  readonly #logger: Logger;
  readonly #coalesceMs: number;
  readonly #heartbeatMs: number;
  readonly #sweepMs: number;
  readonly #connections = new Map<string, Connection>();
  readonly #byTopic = new Map<string, Set<Connection>>();
  #unlisten: (() => Promise<void>) | undefined;
  #timers: NodeJS.Timeout[] = [];
  #listenedBefore = false;
  #recheck: Promise<void> | undefined;
  #recheckAgain = false;

  constructor(db: Database, listen: Listen | undefined, logger: Logger, options: HubOptions = {}) {
    this.#db = db;
    this.#listen = listen;
    this.#logger = logger;
    this.#coalesceMs = options.coalesceMs ?? 300;
    this.#heartbeatMs = options.heartbeatMs ?? 25_000;
    this.#sweepMs = options.sweepMs ?? 60_000;
  }

  get size() {
    return this.#connections.size;
  }

  async start(): Promise<void> {
    if (this.#listen) {
      const { unlisten } = await this.#listen(
        REALTIME_CHANNEL,
        (payload) => this.notify(payload),
        () => {
          // The first call is the initial LISTEN. Later ones follow a reconnect.
          if (this.#listenedBefore) {
            this.#logger.warn('realtime listener reconnected; asking clients to resync');
            this.#broadcast('resync', {});
          }
          this.#listenedBefore = true;
        },
      );
      this.#unlisten = unlisten;
    }
    this.#timers.push(
      setInterval(() => {
        this.#broadcastRaw(': ping\n\n');
        void this.#touchPresence();
      }, this.#heartbeatMs).unref(),
      setInterval(() => {
        void this.sweepSessions();
        void this.sweepPresence();
      }, this.#sweepMs).unref(),
    );
    await this.sweepPresence();
  }

  async stop(): Promise<void> {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    await this.#unlisten?.().catch(() => {});
    const ids = [...this.#connections.keys()];
    if (ids.length)
      await this.#db_(() =>
        withSystem(this.#db, (tx) =>
          tx
            .delete(schema.presenceConnections)
            .where(inArray(schema.presenceConnections.connectionId, ids)),
        ),
      );
    for (const c of [...this.#connections.values()]) {
      this.#write(c, frame('bye', { reason: 'shutdown' }));
      this.disconnect(c.id);
    }
  }

  /** Whether this user may open another stream. */
  hasRoom(userId: string): boolean {
    let n = 0;
    for (const c of this.#connections.values()) if (c.userId === userId) n++;
    return n < MAX_CONNECTIONS_PER_USER;
  }

  /** Opens a stream for a signed-in session. Refuses past the per-user limit. */
  connect(userId: string, sessionId: string, sink: Sink): string | null {
    if (!this.hasRoom(userId)) return null;
    const id = crypto.randomUUID();
    const c: Connection = {
      id,
      userId,
      sessionId,
      sink,
      topics: new Set(),
      pending: new Set(),
      flushTimer: undefined,
      presence: null,
    };
    this.#connections.set(id, c);
    // Online from now on (CLOUD-50).
    void this.#db_(() =>
      withSystem(this.#db, (tx) =>
        tx.insert(schema.presenceConnections).values({ connectionId: id, userId }),
      ),
    );
    // `retry` sets how soon the browser reconnects after a drop.
    sink.write(`retry: 3000\n${frame('hello', { connectionId: id })}`);
    return id;
  }

  disconnect(id: string): void {
    const c = this.#connections.get(id);
    if (!c) return;
    this.#connections.delete(id);
    clearTimeout(c.flushTimer);
    void this.#db_(() =>
      withSystem(this.#db, (tx) =>
        tx
          .delete(schema.presenceConnections)
          .where(eq(schema.presenceConnections.connectionId, id)),
      ),
    );
    for (const t of c.topics) this.#unindex(t, c);
    try {
      c.sink.end();
    } catch {
      // already closed
    }
  }

  /**
   * Replaces a connection's topics with the ones the caller may follow.
   * Returns null when the connection isn't this session's.
   */
  async subscribe(
    connectionId: string,
    sessionId: string,
    topics: string[],
  ): Promise<{ accepted: string[]; denied: string[] } | null> {
    const c = this.#connections.get(connectionId);
    if (!c || c.sessionId !== sessionId) return null;
    const wanted = [...new Set(topics)].slice(0, MAX_TOPICS);
    const allowed = await this.#allowed(c.userId, wanted);
    // The connection may have closed while access was being checked.
    if (!this.#connections.has(connectionId)) return null;
    for (const t of c.topics) if (!allowed.has(t)) this.#unindex(t, c);
    for (const t of allowed) this.#index(t, c);
    c.topics = allowed;
    if (c.presence && !allowed.has(c.presence))
      await this.setPresence(c.id, c.sessionId, null, false);
    return { accepted: [...allowed], denied: wanted.filter((t) => !allowed.has(t)) };
  }

  /** Handles one notification from the database (public for tests). */
  notify(topic: string): void {
    if (topic === 'access') {
      this.#queueTopic('shared');
      void this.recheckAccess();
      return;
    }
    if (topic === 'sessions') {
      void this.sweepSessions();
      return;
    }
    // Who is in a view changed: the people following that view are told (CLOUD-50).
    if (topic.startsWith('presence>')) {
      const view = topic.slice('presence>'.length);
      this.#queueTopic(view, `presence:${view}`);
      return;
    }
    this.#queueTopic(topic);
  }

  /** Drops topics that connections may no longer follow. Concurrent calls coalesce. */
  recheckAccess(): Promise<void> {
    if (this.#recheck) {
      this.#recheckAgain = true;
      return this.#recheck;
    }
    this.#recheck = (async () => {
      do {
        this.#recheckAgain = false;
        for (const c of [...this.#connections.values()]) {
          if (c.topics.size === 0) continue;
          try {
            const allowed = await this.#allowed(c.userId, [...c.topics]);
            const lost = [...c.topics].filter((t) => !allowed.has(t));
            if (lost.length === 0 || !this.#connections.has(c.id)) continue;
            for (const t of lost) {
              this.#unindex(t, c);
              c.topics.delete(t);
              c.pending.delete(t);
            }
            if (c.presence && lost.includes(c.presence))
              await this.setPresence(c.id, c.sessionId, null, false);
            this.#write(c, frame('revoked', { topics: lost }));
          } catch (err) {
            this.#logger.error({ err, connectionId: c.id }, 'realtime access re-check failed');
          }
        }
      } while (this.#recheckAgain);
    })().finally(() => {
      this.#recheck = undefined;
    });
    return this.#recheck;
  }

  /** Closes streams whose session has ended, expired or whose account was disabled. */
  async sweepSessions(): Promise<void> {
    const sessionIds = [...new Set([...this.#connections.values()].map((c) => c.sessionId))];
    if (sessionIds.length === 0) return;
    try {
      const now = new Date();
      const live = await withSystem(this.#db, (tx) =>
        tx
          .select({ id: schema.sessions.id })
          .from(schema.sessions)
          .innerJoin(schema.users, eq(schema.users.id, schema.sessions.userId))
          .where(
            and(
              inArray(schema.sessions.id, sessionIds),
              isNull(schema.sessions.revokedAt),
              gt(schema.sessions.expiresAt, now),
              gt(schema.sessions.idleExpiresAt, now),
              eq(schema.users.status, 'active'),
            ),
          ),
      );
      const alive = new Set(live.map((r) => r.id));
      for (const c of [...this.#connections.values()]) {
        if (alive.has(c.sessionId)) continue;
        this.#write(c, frame('bye', { reason: 'signed-out' }));
        this.disconnect(c.id);
      }
    } catch (err) {
      this.#logger.error({ err }, 'realtime session sweep failed');
    }
  }

  /**
   * Says which view a tab shows (one of the topics it follows, or null), and
   * whether its person is idle. Returns false when the connection isn't this
   * session's or the view isn't followed.
   */
  async setPresence(
    connectionId: string,
    sessionId: string,
    topic: string | null,
    idle: boolean,
  ): Promise<boolean> {
    const c = this.#connections.get(connectionId);
    if (!c || c.sessionId !== sessionId) return false;
    if (topic !== null && !c.topics.has(topic)) return false;
    c.presence = topic;
    await withSystem(this.#db, (tx) =>
      tx
        .insert(schema.presenceConnections)
        .values({ connectionId, userId: c.userId, topic, idle })
        .onConflictDoUpdate({
          target: schema.presenceConnections.connectionId,
          set: { topic, idle, seenAt: sql`now()` },
        }),
    );
    return true;
  }

  /** Whether `userId` may follow `topic` (and so see who else is there). */
  async mayFollow(userId: string, topic: string): Promise<boolean> {
    return (await this.#allowed(userId, [topic])).has(topic);
  }

  /** Removes connections whose API process stopped heartbeating. */
  async sweepPresence(): Promise<void> {
    await this.#db_(() =>
      withSystem(this.#db, (tx) =>
        tx
          .delete(schema.presenceConnections)
          .where(
            lt(
              schema.presenceConnections.seenAt,
              sql`now() - make_interval(secs => ${PRESENCE_STALE_SECONDS * 2})`,
            ),
          ),
      ),
    );
  }

  async #touchPresence() {
    const ids = [...this.#connections.keys()];
    if (ids.length === 0) return;
    await this.#db_(() =>
      withSystem(this.#db, (tx) =>
        tx
          .update(schema.presenceConnections)
          .set({ seenAt: sql`now()` })
          .where(inArray(schema.presenceConnections.connectionId, ids)),
      ),
    );
  }

  /** Presence is best-effort: a failed write is logged, never thrown at the stream. */
  async #db_(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (err) {
      this.#logger.warn({ err }, 'presence update failed');
    }
  }

  async #allowed(userId: string, topics: string[]): Promise<Set<string>> {
    const allowed = new Set<string>();
    if (topics.length === 0) return allowed;
    await withPrincipal(this.#db, userId, async (tx) => {
      for (const topic of topics) {
        // Your own notifications (CLOUD-48), nobody else's.
        if (topic === `notifications:${userId}`) {
          allowed.add(topic);
          continue;
        }
        const ref = topicResource(topic);
        if (ref === 'self') allowed.add(topic);
        else if (ref && (await effectiveRole(tx, ref))) allowed.add(topic);
      }
    });
    return allowed;
  }

  #index(topic: string, c: Connection) {
    let set = this.#byTopic.get(topic);
    if (!set) this.#byTopic.set(topic, (set = new Set()));
    set.add(c);
  }

  #unindex(topic: string, c: Connection) {
    const set = this.#byTopic.get(topic);
    set?.delete(c);
    if (set?.size === 0) this.#byTopic.delete(topic);
  }

  #queueTopic(topic: string, as = topic) {
    const set = this.#byTopic.get(topic);
    if (!set) return;
    for (const c of set) {
      c.pending.add(as);
      c.flushTimer ??= setTimeout(() => this.#flush(c), this.#coalesceMs);
    }
  }

  #flush(c: Connection) {
    c.flushTimer = undefined;
    if (c.pending.size === 0) return;
    const topics = [...c.pending];
    c.pending.clear();
    this.#write(c, frame('change', { topics }));
  }

  #broadcast(event: string, data: unknown) {
    this.#broadcastRaw(frame(event, data));
  }

  #broadcastRaw(chunk: string) {
    for (const c of this.#connections.values()) this.#write(c, chunk);
  }

  #write(c: Connection, chunk: string) {
    try {
      c.sink.write(chunk);
    } catch (err) {
      this.#logger.debug({ err, connectionId: c.id }, 'realtime write failed; closing');
      this.disconnect(c.id);
    }
  }
}
