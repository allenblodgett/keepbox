'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import { api } from './api';

/** Your own status (CLOUD-50), shared by the account menu, the bell and the status dialog. */

export type Availability = 'auto' | 'away' | 'dnd' | 'invisible';
export type Shown = 'online' | 'away' | 'dnd' | 'offline';
export interface MyStatus {
  availability: Availability;
  message: string | null;
  clearAt: string | null;
  shown: Shown;
}

let current: MyStatus | null = null;
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

function load() {
  loading ??= api<MyStatus>('/status')
    .then((s) => {
      current = s;
      emit();
    })
    .catch(() => {})
    .finally(() => {
      loading = null;
    });
  return loading;
}

export async function setMyStatus(next: {
  availability: Availability;
  message: string | null;
  clearAt: string | null;
}) {
  current = await api<MyStatus>('/status', { method: 'PUT', body: next });
  emit();
}

export function useMyStatus(): MyStatus | null {
  useEffect(() => {
    void load();
    // A status that clears itself (or idling) changes what others see.
    const t = setInterval(() => void load(), 60_000);
    return () => clearInterval(t);
  }, []);
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => current,
    () => null,
  );
}

/** How these people appear right now (for member lists and pickers), refreshed every minute. */
export function useStatuses(
  ids: readonly string[],
): Map<string, { shown: Shown; message: string | null }> {
  const key = [...new Set(ids)].sort().join(',');
  const [map, setMap] = useState(new Map<string, { shown: Shown; message: string | null }>());
  useEffect(() => {
    if (!key) {
      setMap(new Map());
      return;
    }
    let live = true;
    const load = () =>
      api<{ id: string; shown: Shown; message: string | null }[]>(
        `/status/people?ids=${key.split(',').slice(0, 100).join(',')}`,
      ).then(
        (rows) =>
          live && setMap(new Map(rows.map((r) => [r.id, { shown: r.shown, message: r.message }]))),
        () => {},
      );
    void load();
    const t = setInterval(() => void load(), 60_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [key]);
  return map;
}
