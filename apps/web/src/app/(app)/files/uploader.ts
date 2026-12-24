/**
 * Browser uploads (CLOUD-19). Small files go up in one request. Large files
 * use resumable sessions: fixed-size parts, each checksummed (SHA-256) in the
 * browser, sent three at a time with automatic retries. The session ID is
 * remembered per file, so re-selecting the same file after a reload or a
 * dropped connection continues where it stopped.
 */

/**
 * Larger files go up in parts. Kept under 10 MB: in development the web
 * server proxies the API and won't forward request bodies above that.
 */
const RESUMABLE_FROM = 8 * 1024 * 1024;
const PARALLEL = 3;
const MAX_ATTEMPTS = 5;

interface Status {
  id: string;
  chunkSize: number;
  partCount: number;
  received: number[];
  receivedBytes: number;
  nextPart: number | null;
  status: string;
}

export interface UploadHandle {
  /** Resolves with the server's answer (for Photos: `{status, assetId}`). */
  done: Promise<Record<string, unknown> | undefined>;
  cancel: () => void;
}

/** Where an upload goes: a folder in Files, or a Photos library (CLOUD-4). */
export type UploadTarget = { target: 'files'; parentId: string | null } | { target: 'media' };

class UploadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function problemTitle(xhr: XMLHttpRequest): string {
  try {
    return (
      (JSON.parse(xhr.responseText) as { title?: string }).title ?? `Upload failed (${xhr.status})`
    );
  } catch {
    return `Upload failed (${xhr.status})`;
  }
}

/** XHR (not fetch) because only XHR reports upload progress. */
function send(
  method: 'PUT' | 'POST',
  url: string,
  body: Blob | null,
  headers: Record<string, string>,
  onProgress: (loaded: number) => void,
  signal: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url);
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve(xhr.responseText)
        : reject(new UploadError(xhr.status, problemTitle(xhr)));
    xhr.onerror = () => reject(new UploadError(0, 'Network error'));
    xhr.onabort = () => reject(new DOMException('Cancelled', 'AbortError'));
    signal.addEventListener('abort', () => xhr.abort(), { once: true });
    xhr.send(body);
  });
}

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { credentials: 'same-origin', ...init });
  if (!res.ok) {
    const problem = (await res.json().catch(() => null)) as { title?: string } | null;
    throw new UploadError(res.status, problem?.title ?? `Request failed (${res.status})`);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const resumeKey = (spaceId: string, parentId: string | null, file: File) =>
  `cloud-upload:${spaceId}:${parentId ?? 'root'}:${file.name}:${file.size}:${file.lastModified}`;

function remember(key: string, id: string | null) {
  try {
    if (id) localStorage.setItem(key, id);
    else localStorage.removeItem(key);
  } catch {
    // Private mode etc.: uploads still work, they just can't resume after a reload.
  }
}

function recall(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(t);
      reject(new DOMException('Cancelled', 'AbortError'));
    });
  });

/**
 * Files uploading at once, shared by Files, Photos and Pages. The rest wait
 * their turn (in the order they were picked) instead of all starting together
 * and each crawling along.
 */
const FILES_AT_ONCE = 3;
let uploading = 0;
const waiting: (() => void)[] = [];

const takeTurn = (signal: AbortSignal, onWait: () => void) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException('Cancelled', 'AbortError'));
    if (uploading < FILES_AT_ONCE) {
      uploading++;
      return resolve();
    }
    const go = () => {
      signal.removeEventListener('abort', cancel);
      uploading++;
      resolve();
    };
    const cancel = () => {
      const i = waiting.indexOf(go);
      if (i >= 0) waiting.splice(i, 1);
      reject(new DOMException('Cancelled', 'AbortError'));
    };
    waiting.push(go);
    signal.addEventListener('abort', cancel, { once: true });
    // After startUpload returns, so the caller has listed the upload already.
    queueMicrotask(onWait);
  });

const endTurn = () => {
  uploading--;
  waiting.shift()?.();
};

export function startUpload(
  spaceId: string,
  parentIdOrTarget: string | null | UploadTarget,
  file: File,
  onProgress: (loaded: number, total: number, note?: string) => void,
): UploadHandle {
  const dest: UploadTarget =
    parentIdOrTarget !== null && typeof parentIdOrTarget === 'object'
      ? parentIdOrTarget
      : { target: 'files', parentId: parentIdOrTarget };
  const parentId = dest.target === 'files' ? dest.parentId : null;
  const parse = (text: string | undefined) => {
    try {
      return text ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const controller = new AbortController();
  const { signal } = controller;
  const type = file.type || 'application/octet-stream';
  let sessionId: string | null = null;

  const simple = async () => {
    const qs = new URLSearchParams({ spaceId, name: file.name });
    if (dest.target === 'media') {
      if (file.lastModified) qs.set('modified', String(file.lastModified));
    } else {
      qs.set('onConflict', 'version');
      if (parentId) qs.set('parentId', parentId);
    }
    const url =
      dest.target === 'media'
        ? `/api/v1/media/upload?${qs.toString()}`
        : `/api/v1/files/content?${qs.toString()}`;
    return parse(
      await send(
        'PUT',
        url,
        file,
        { 'content-type': type },
        (l) => onProgress(l, file.size),
        signal,
      ),
    );
  };

  const resumable = async () => {
    const key = resumeKey(spaceId, dest.target === 'media' ? 'photos' : parentId, file);
    let status: Status | null = null;
    const previous = recall(key);
    if (previous) {
      status = await json<Status>(`/api/v1/uploads/${previous}`).catch(() => null);
      if (status?.status !== 'active') status = null;
      else onProgress(status.receivedBytes, file.size, 'Resuming');
    }
    if (!status) {
      status = await json<Status>('/api/v1/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          spaceId,
          parentId,
          name: file.name,
          size: file.size,
          contentType: type,
          ...(dest.target === 'media' && {
            target: 'media',
            ...(file.lastModified && { fileModifiedAt: file.lastModified }),
          }),
        }),
      });
      remember(key, status.id);
    }
    sessionId = status.id;
    const { chunkSize, partCount } = status;

    const have = new Set(status.received);
    const queue = Array.from({ length: partCount }, (_, i) => i + 1).filter((n) => !have.has(n));
    let confirmed = status.receivedBytes;
    const inFlight = new Map<number, number>();
    const report = () =>
      onProgress(confirmed + [...inFlight.values()].reduce((a, b) => a + b, 0), file.size);

    const sendPart = async (n: number) => {
      const blob = file.slice((n - 1) * chunkSize, Math.min(n * chunkSize, file.size));
      const checksum = await sha256Hex(blob);
      for (let attempt = 1; ; attempt++) {
        try {
          await send(
            'PUT',
            `/api/v1/uploads/${sessionId}/parts/${n}`,
            blob,
            { 'content-type': 'application/octet-stream', 'x-content-sha256': checksum },
            (loaded) => {
              inFlight.set(n, loaded);
              report();
            },
            signal,
          );
          inFlight.delete(n);
          confirmed += blob.size;
          report();
          return;
        } catch (err) {
          inFlight.delete(n);
          const retryable = !(err instanceof UploadError) || err.status === 0 || err.status >= 500;
          if (signal.aborted || !retryable || attempt >= MAX_ATTEMPTS) throw err;
          onProgress(
            confirmed,
            file.size,
            `Connection problem, retrying (${attempt}/${MAX_ATTEMPTS - 1})…`,
          );
          await sleep(1000 * 2 ** (attempt - 1), signal);
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(PARALLEL, queue.length) }, async () => {
        for (let n = queue.shift(); n !== undefined; n = queue.shift()) await sendPart(n);
      }),
    );
    onProgress(file.size, file.size, 'Verifying…');
    const result = await json<Record<string, unknown>>(`/api/v1/uploads/${sessionId}/complete`, {
      method: 'POST',
    });
    remember(key, null);
    return result;
  };

  const run = async () => {
    await takeTurn(signal, () => onProgress(0, file.size, 'Waiting'));
    try {
      return await (file.size >= RESUMABLE_FROM ? resumable() : simple());
    } finally {
      endTurn();
    }
  };

  const done = run().catch(async (err: unknown) => {
    if (signal.aborted && sessionId) {
      await fetch(`/api/v1/uploads/${sessionId}`, {
        method: 'DELETE',
        credentials: 'same-origin',
      }).catch(() => {});
      remember(resumeKey(spaceId, dest.target === 'media' ? 'photos' : parentId, file), null);
    }
    throw err;
  });

  return { done, cancel: () => controller.abort() };
}
