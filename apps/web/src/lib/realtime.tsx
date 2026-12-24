'use client';

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { api } from './api';

/**
 * The realtime channel (CLOUD-46, ADR-0026). One event stream per tab tells
 * open views *that* something they show changed; views refetch through the
 * normal API. After a dropped connection the browser reconnects by itself and
 * every view refreshes once, so nothing missed while offline stays stale.
 */

type Listener = {
  /** Topics to follow. */
  topics: readonly string[];
  /** Change hints to react to (default: the topics), e.g. `presence:<topic>`. */
  match?: readonly string[];
  onChange: () => void;
};
export type LiveState = 'connecting' | 'live' | 'offline';

/** Close the stream after this long in a background tab; reopen (and resync) on return. */
const HIDDEN_CLOSE_MS = 5 * 60_000;
/** No keyboard or pointer use for this long shows you as away. */
const IDLE_AFTER_MS = 5 * 60_000;
/** Show "offline" only after this long without a stream, so brief blips go unnoticed. */
const OFFLINE_AFTER_MS = 8_000;

class RealtimeClient {
  #source: EventSource | null = null;
  #connectionId: string | null = null;
  #listeners = new Set<Listener>();
  #synced = '';
  /** Topics the server has confirmed for this connection. */
  #following = new Set<string>();
  #syncTimer: ReturnType<typeof setTimeout> | undefined;
  #hiddenTimer: ReturnType<typeof setTimeout> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #offlineTimer: ReturnType<typeof setTimeout> | undefined;
  #offlinePending = false;
  #retryMs = 2_000;
  #stopped = false;
  #state: LiveState = 'connecting';
  #stateListeners = new Set<() => void>();
  /** The view this tab shows, for "who else is here" (CLOUD-50). */
  #presence: string | null = null;
  #idle = false;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;
  #sentPresence = '';

  start() {
    this.#stopped = false;
    document.addEventListener('visibilitychange', this.#onVisibility);
    window.addEventListener('online', this.#onOnline);
    for (const e of ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const)
      window.addEventListener(e, this.#onActivity, { passive: true });
    this.#onActivity();
    this.#open();
  }

  stop() {
    this.#stopped = true;
    document.removeEventListener('visibilitychange', this.#onVisibility);
    window.removeEventListener('online', this.#onOnline);
    for (const e of ['pointerdown', 'pointermove', 'keydown', 'wheel'] as const)
      window.removeEventListener(e, this.#onActivity);
    for (const t of [
      this.#syncTimer,
      this.#hiddenTimer,
      this.#retryTimer,
      this.#offlineTimer,
      this.#idleTimer,
    ])
      clearTimeout(t);
    this.#offlinePending = false;
    this.#close();
  }

  get state() {
    return this.#state;
  }

  subscribeState = (fn: () => void) => {
    this.#stateListeners.add(fn);
    return () => void this.#stateListeners.delete(fn);
  };

  listen(listener: Listener) {
    this.#listeners.add(listener);
    this.#scheduleSync();
    return () => {
      this.#listeners.delete(listener);
      this.#scheduleSync();
    };
  }

  #setState(state: LiveState) {
    if (state === this.#state) return;
    this.#state = state;
    for (const fn of this.#stateListeners) fn();
  }

  #open() {
    if (this.#source || this.#stopped) return;
    clearTimeout(this.#retryTimer);
    const source = new EventSource('/api/v1/realtime');
    this.#source = source;
    this.#startOffline();

    source.addEventListener('hello', (e) => {
      const { connectionId } = JSON.parse((e as MessageEvent<string>).data) as {
        connectionId: string;
      };
      this.#connectionId = connectionId;
      this.#synced = '';
      this.#retryMs = 2_000;
      this.#cancelOffline();
      this.#setState('live');
      // Every topic counts as new on this connection, so once they are
      // confirmed every view refreshes: after a reconnect, anything could have
      // changed meanwhile.
      this.#following.clear();
      this.#sentPresence = '';
      this.#sync();
    });
    source.addEventListener('change', (e) => {
      const { topics } = JSON.parse((e as MessageEvent<string>).data) as { topics: string[] };
      const changed = new Set(topics);
      for (const l of this.#listeners)
        if ((l.match ?? l.topics).some((t) => changed.has(t))) l.onChange();
    });
    // Access was lost: the view's next fetch shows what is still visible (or nothing).
    source.addEventListener('revoked', (e) => {
      const { topics } = JSON.parse((e as MessageEvent<string>).data) as { topics: string[] };
      const lost = new Set(topics);
      for (const l of this.#listeners) if (l.topics.some((t) => lost.has(t))) l.onChange();
    });
    source.addEventListener('resync', () => this.#notifyAll());
    source.addEventListener('bye', (e) => {
      const { reason } = JSON.parse((e as MessageEvent<string>).data) as { reason: string };
      if (reason === 'signed-out') {
        // The session is gone: stop for good. The next API call shows sign-in.
        this.#stopped = true;
        this.#close();
        this.#setState('offline');
      }
      // On 'shutdown' the browser reconnects to another (or the restarted) server.
    });
    source.onerror = () => {
      this.#connectionId = null;
      this.#startOffline();
      // A network drop is retried by the browser itself. A refused stream (signed
      // out, too many tabs, server error) closes the source; retry with backoff.
      if (source.readyState === EventSource.CLOSED) {
        this.#close();
        if (this.#stopped) return;
        this.#retryTimer = setTimeout(() => this.#open(), this.#retryMs);
        this.#retryMs = Math.min(this.#retryMs * 2, 60_000);
      }
    };
  }

  /** Shows "offline" if no stream is up within the grace period (not reset by retries). */
  #startOffline() {
    if (this.#offlinePending || this.#state === 'offline') return;
    this.#offlinePending = true;
    this.#offlineTimer = setTimeout(() => {
      this.#offlinePending = false;
      this.#setState('offline');
    }, OFFLINE_AFTER_MS);
  }

  #cancelOffline() {
    clearTimeout(this.#offlineTimer);
    this.#offlinePending = false;
  }

  #close() {
    this.#source?.close();
    this.#source = null;
    this.#connectionId = null;
  }

  #notifyAll() {
    for (const l of this.#listeners) l.onChange();
  }

  #onVisibility = () => {
    clearTimeout(this.#hiddenTimer);
    if (document.visibilityState === 'hidden') this.#setIdle(true);
    else this.#onActivity();
    if (document.visibilityState === 'hidden') {
      this.#hiddenTimer = setTimeout(() => this.#close(), HIDDEN_CLOSE_MS);
    } else if (!this.#source && !this.#stopped) {
      this.#open();
    }
  };

  #onOnline = () => {
    if (!this.#source && !this.#stopped) this.#open();
  };

  /** Which view this tab shows (null when none); others on it can see you. */
  setPresence(topic: string | null) {
    this.#presence = topic;
    this.#sendPresence();
  }

  get presence() {
    return this.#presence;
  }

  #lastActivity = 0;
  #onActivity = () => {
    const now = Date.now();
    // Input events come in floods; a timer reset every few seconds is plenty.
    if (now - this.#lastActivity < 5_000 && !this.#idle) return;
    this.#lastActivity = now;
    this.#setIdle(false);
    clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => this.#setIdle(true), IDLE_AFTER_MS);
  };

  #setIdle(idle: boolean) {
    if (idle === this.#idle) return;
    this.#idle = idle;
    this.#sendPresence();
  }

  #sendPresence() {
    const id = this.#connectionId;
    if (!id) return;
    // Only a view the server confirmed this tab follows.
    const topic = this.#presence && this.#following.has(this.#presence) ? this.#presence : null;
    const key = `${topic ?? ''}|${this.#idle}`;
    if (key === this.#sentPresence) return;
    this.#sentPresence = key;
    api(`/realtime/${id}/presence`, { method: 'PUT', body: { topic, idle: this.#idle } }).catch(
      () => {
        this.#sentPresence = '';
      },
    );
  }

  #scheduleSync() {
    clearTimeout(this.#syncTimer);
    this.#syncTimer = setTimeout(() => this.#sync(), 50);
  }

  /** Tells the server which topics this tab follows (the union of every live view). */
  #sync() {
    const id = this.#connectionId;
    if (!id) return;
    const topics = [...new Set([...this.#listeners].flatMap((l) => l.topics))].sort();
    const key = topics.join('\n');
    if (key === this.#synced) return;
    this.#synced = key;
    api<{ accepted: string[] }>(`/realtime/${id}/topics`, { method: 'PUT', body: { topics } })
      .then(({ accepted }) => {
        if (id !== this.#connectionId) return;
        // A view fetched before its topic was confirmed may have missed a change
        // in between: those views refresh once now (subscribe, then fetch).
        const added = new Set(accepted.filter((t) => !this.#following.has(t)));
        this.#following = new Set(accepted);
        this.#sendPresence();
        if (added.size === 0) return;
        for (const l of this.#listeners) if (l.topics.some((t) => added.has(t))) l.onChange();
      })
      .catch(() => {
        // The stream dropped meanwhile; the next hello syncs again.
        this.#synced = '';
      });
  }
}

const RealtimeContext = createContext<RealtimeClient | null>(null);

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const [client] = useState(() => new RealtimeClient());
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, [client]);
  return <RealtimeContext.Provider value={client}>{children}</RealtimeContext.Provider>;
}

/**
 * Calls `onChange` when anything shown under `topics` changes, and once after a
 * reconnect. Calls are throttled: the first runs at once, a burst after it
 * runs once more at the end of `throttleMs`.
 */
export function useLive(
  topics: readonly string[] | null,
  onChange: () => void,
  throttleMs = 1_000,
) {
  const client = useContext(RealtimeContext);
  const callback = useRef(onChange);
  callback.current = onChange;
  const key = topics?.join('\n') ?? '';

  useEffect(() => {
    if (!client || !key) return;
    let last = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const fire = () => {
      last = Date.now();
      callback.current();
    };
    const off = client.listen({
      topics: key.split('\n'),
      onChange: () => {
        const wait = last + throttleMs - Date.now();
        if (wait <= 0 && !trailing) fire();
        else
          trailing ??= setTimeout(
            () => {
              trailing = undefined;
              fire();
            },
            Math.max(wait, 0),
          );
      },
    });
    return () => {
      off();
      clearTimeout(trailing);
    };
  }, [client, key, throttleMs]);
}

/** Whether the realtime channel is up, for a quiet "offline" hint. */
export function useLiveState(): LiveState {
  const client = useContext(RealtimeContext);
  const subscribe = useMemo(() => client?.subscribeState ?? (() => () => {}), [client]);
  return useSyncExternalStore(
    subscribe,
    () => client?.state ?? 'live',
    () => 'live',
  );
}

export interface PresentPerson {
  id: string;
  name: string;
  shown: 'online' | 'away' | 'dnd' | 'offline';
  message: string | null;
}

/**
 * Says this view is open in this tab, and returns who else has it open, live
 * (CLOUD-50). `topic` is the view's realtime topic; null when there's none.
 */
export function usePresence(topic: string | null): PresentPerson[] {
  const client = useContext(RealtimeContext);
  const [people, setPeople] = useState<PresentPerson[]>([]);
  useEffect(() => {
    if (!client || !topic) {
      setPeople([]);
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      clearTimeout(timer);
      // A short pause lets arrivals and departures settle into one fetch.
      timer = setTimeout(() => {
        api<PresentPerson[]>(`/presence?topic=${encodeURIComponent(topic)}`).then(
          (p) => live && setPeople(p),
          () => live && setPeople([]),
        );
      }, 150);
    };
    client.setPresence(topic);
    const off = client.listen({
      topics: [topic],
      match: [`presence:${topic}`, topic],
      onChange: load,
    });
    load();
    return () => {
      live = false;
      clearTimeout(timer);
      off();
      if (client.presence === topic) client.setPresence(null);
    };
  }, [client, topic]);
  return people;
}
