import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type Socket } from 'node:net';

export class TargetError extends Error {
  override name = 'TargetError';
}

/** IPv4 ranges a webhook may not reach unless an administrator allowed private targets. */
const PRIVATE_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 3], // multicast, reserved, broadcast
];
/** IPv6 ranges likewise (those embedding an IPv4 address are unwrapped first, below). */
const PRIVATE_V6: [string, number][] = [
  ['::', 96], // unspecified, loopback, IPv4-compatible (::a.b.c.d)
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments (Teredo, ORCHID…)
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated, still routed by some)
  ['ff00::', 8], // multicast
];
const privateV4 = new BlockList();
for (const [net, bits] of PRIVATE_V4) privateV4.addSubnet(net, bits, 'ipv4');
const privateV6 = new BlockList();
for (const [net, bits] of PRIVATE_V6) privateV6.addSubnet(net, bits, 'ipv6');

/** An IPv6 address as 16 bytes, or null when it isn't one. */
function v6Bytes(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  let text = ip.toLowerCase().replace(/%.*$/, '');
  // A trailing dotted quad (::ffff:1.2.3.4) becomes two hex groups.
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined
      ? left
      : [
          ...left,
          ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill('0'),
          ...right,
        ];
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => {
    const n = Number.parseInt(g, 16);
    return [n >> 8, n & 0xff];
  });
}

const v4Of = (b: number[], at: number) => b.slice(at, at + 4).join('.');

/**
 * Whether an address is one a webhook may not reach unless an administrator
 * allowed private targets. IPv6 forms that carry an IPv4 address (mapped
 * `::ffff:7f00:1`, compatible `::7f00:1`, NAT64 `64:ff9b::/96`, 6to4
 * `2002::/16`) are judged by that IPv4 address.
 */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return privateV4.check(ip, 'ipv4');
  const b = v6Bytes(ip);
  if (!b) return true; // not an address at all: never connect
  const zeros = (n: number) => b.slice(0, n).every((x) => x === 0);
  // ::a.b.c.d (compatible; includes :: and ::1) and ::ffff:a.b.c.d (mapped)
  if (zeros(10) && ((b[10] === 0 && b[11] === 0) || (b[10] === 0xff && b[11] === 0xff)))
    return privateV4.check(v4Of(b, 12), 'ipv4');
  // NAT64 well-known prefix 64:ff9b::/96
  if (
    b[0] === 0x00 &&
    b[1] === 0x64 &&
    b[2] === 0xff &&
    b[3] === 0x9b &&
    b.slice(4, 12).every((x) => x === 0)
  )
    return privateV4.check(v4Of(b, 12), 'ipv4');
  // 6to4 2002:a.b.c.d::/48
  if (b[0] === 0x20 && b[1] === 0x02 && privateV4.check(v4Of(b, 2), 'ipv4')) return true;
  return privateV6.check(ip.replace(/%.*$/, ''), 'ipv6');
}

/** Checks a target URL's shape (before any lookup): https, or http only for private targets. */
export function checkTargetUrl(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TargetError('Enter a full address, like https://example.com/hook');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowPrivate))
    throw new TargetError('The address must use https');
  if (url.username || url.password)
    throw new TargetError('Put credentials in the receiver, not the address');
  return url;
}

export interface SendResult {
  status: number;
  ms: number;
  /** The start of the response body, for the delivery log. */
  excerpt: string;
}

/** The longest a whole exchange may take: lookup, connect, headers and body. */
const TIMEOUT_MS = 10_000;
/** How much of a delivery's response is read (for the log); the rest is never downloaded. */
const EXCERPT_BYTES = 1024;

/** Rejects with `message` once `deadline` (ms since the epoch) passes. */
function beforeDeadline<T>(work: Promise<T>, deadline: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new TargetError(message)),
        Math.max(0, deadline - Date.now()),
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Resolves a host and refuses private addresses (unless allowed); returns the address to connect to. */
async function resolveChecked(url: URL, allowPrivate: boolean) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true });
  if (addresses.length === 0) throw new TargetError('The address doesn’t resolve');
  if (!allowPrivate && addresses.some((a) => isPrivateAddress(a.address)))
    throw new TargetError('The address points to a private network');
  return addresses[0]!;
}

const pinned =
  (chosen: { address: string; family: number }) =>
  (_hostname: string, opts: unknown, cb: (...args: unknown[]) => void) => {
    if ((opts as { all?: boolean }).all)
      cb(null, [{ address: chosen.address, family: chosen.family }]);
    else cb(null, chosen.address, chosen.family);
  };

/**
 * One request with the protections every outgoing call gets: the host is
 * resolved and every address checked, the connection goes to a checked
 * address (so DNS can't swap in a private one afterwards) and is checked
 * again once connected, redirects aren't followed, the whole exchange has a
 * hard deadline (a receiver trickling bytes can't hold it open), and at most
 * `maxBytes` of the answer is read: past that it is cut off, or refused.
 */
async function exchange(
  target: string,
  options: {
    allowPrivate: boolean;
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
    maxBytes: number;
    overflow: 'truncate' | 'refuse';
    timeoutMs?: number | undefined;
  },
): Promise<{ status: number; text: string; ms: number }> {
  const url = checkTargetUrl(target, options.allowPrivate);
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const late = `No complete answer within ${Math.round(timeoutMs / 1000)} seconds`;
  const deadline = Date.now() + timeoutMs;
  const chosen = await beforeDeadline(resolveChecked(url, options.allowPrivate), deadline, late);
  const started = Date.now();
  const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, text = '', status = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy(); // stop reading (and free the socket) whatever's left
      if (err) reject(err);
      else resolve({ status, text, ms: Date.now() - started });
    };
    const req = doRequest(
      url,
      {
        method: options.method,
        headers: options.headers,
        // Connect to the address that was checked, whatever DNS says now.
        lookup: pinned(chosen) as never,
        agent: false,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
          if (size < options.maxBytes) return;
          if (options.overflow === 'refuse') finish(new TargetError('The document is too large'));
          else
            finish(
              null,
              Buffer.concat(chunks).subarray(0, options.maxBytes).toString('utf8'),
              status,
            );
        });
        res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8'), status));
        res.on('error', (e) => finish(e));
      },
    );
    const timer = setTimeout(
      () => finish(new TargetError(late)),
      Math.max(0, deadline - Date.now()),
    );
    req.on('socket', (socket: Socket) => {
      socket.once('connect', () => {
        // Belt and braces: whatever was connected to must still be allowed.
        if (!options.allowPrivate && socket.remoteAddress && isPrivateAddress(socket.remoteAddress))
          finish(new TargetError('The address points to a private network'));
      });
    });
    req.on('error', (e) => finish(e));
    req.end(options.body);
  });
}

/**
 * GETs a small JSON document (extension manifests, CLOUD-55) with the same
 * protections as deliveries: checked and pinned address, no redirects,
 * a deadline and a size limit.
 */
export async function fetchJson(
  target: string,
  options: { allowPrivate: boolean; maxBytes?: number; timeoutMs?: number },
): Promise<unknown> {
  const res = await exchange(target, {
    allowPrivate: options.allowPrivate,
    method: 'GET',
    headers: { accept: 'application/json', 'user-agent': 'Keepbox/1' },
    maxBytes: options.maxBytes ?? 256 * 1024,
    overflow: 'refuse',
    timeoutMs: options.timeoutMs,
  });
  if (res.status !== 200)
    throw new TargetError(
      `The address answered ${res.status || 'nothing'}${res.status >= 300 && res.status < 400 ? ' (redirects aren’t followed)' : ''}`,
    );
  try {
    return JSON.parse(res.text) as unknown;
  } catch {
    throw new TargetError('That isn’t valid JSON');
  }
}

/**
 * POSTs a delivery (see `exchange` for the protections). Only the first
 * kilobyte of the answer is read, for the delivery log.
 */
export async function send(
  target: string,
  headers: Record<string, string>,
  body: string,
  options: { allowPrivate: boolean; timeoutMs?: number },
): Promise<SendResult> {
  const res = await exchange(target, {
    allowPrivate: options.allowPrivate,
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': 'Keepbox-Webhooks/1',
      ...headers,
    },
    body,
    maxBytes: EXCERPT_BYTES,
    overflow: 'truncate',
    timeoutMs: options.timeoutMs,
  });
  return { status: res.status, ms: res.ms, excerpt: res.text.slice(0, 1000) };
}
