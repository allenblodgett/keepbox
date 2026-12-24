import { Client, type Entry } from 'ldapts';

/** What Keepbox needs to talk to a directory (the password in the clear, only in memory). */
export interface DirectoryConfig {
  url: string;
  startTls: boolean;
  caCert: string | null;
  bindDn: string;
  bindPassword: string;
  userBaseDn: string;
  userFilter: string;
  loginAttribute: string;
  idAttribute: string;
  emailAttribute: string;
  nameAttribute: string;
  groupBaseDn: string | null;
  groupFilter: string;
  groupMemberAttribute: string;
  groupNameAttribute: string;
}

export interface DirectoryUser {
  dn: string;
  /** Stable across renames and moves (entryUUID / objectGUID). */
  externalId: string;
  username: string | null;
  email: string | null;
  name: string | null;
  /** Active Directory's "account disabled" flag. */
  disabled: boolean;
}

export class DirectoryError extends Error {
  override name = 'DirectoryError';
}

const TIMEOUT_MS = 10_000;
const PAGE_SIZE = 500;
/** Nested groups deeper than this are almost certainly a loop or a mistake. */
const MAX_DEPTH = 16;

/** RFC 4515: a value that can't change the meaning of a search filter. */
export function escapeFilterValue(value: string): string {
  return value.replace(/[\\*()\0]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

const ATTRIBUTE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
export function assertAttribute(name: string): string {
  if (!ATTRIBUTE.test(name)) throw new DirectoryError(`“${name}” isn’t an attribute name`);
  return name;
}

/** A filter written by an administrator: must be one parenthesised expression. */
export function assertFilter(filter: string): string {
  const f = filter.trim();
  let depth = 0;
  for (const ch of f) {
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) break;
  }
  if (!f.startsWith('(') || !f.endsWith(')') || depth !== 0)
    throw new DirectoryError('Filters must be wrapped in parentheses, like (objectClass=person)');
  return f;
}

/** Distinguished names compare case-insensitively, ignoring spaces after commas. */
export const normalizeDn = (dn: string) =>
  dn
    .trim()
    .toLowerCase()
    .replace(/\s*,\s*/g, ',');

/** Active Directory's objectGUID (little-endian first three parts) as a UUID string. */
export function guidToString(b: Buffer): string {
  const h = (start: number, end: number, reverse: boolean) => {
    const part = b.subarray(start, end);
    return Buffer.from(reverse ? [...part].reverse() : part).toString('hex');
  };
  return `${h(0, 4, true)}-${h(4, 6, true)}-${h(6, 8, true)}-${h(8, 10, false)}-${h(10, 16, false)}`;
}

const first = (v: Entry[string] | undefined): string | Buffer | null => {
  if (v === undefined) return null;
  const x = Array.isArray(v) ? v[0] : v;
  return x ?? null;
};
const text = (v: Entry[string] | undefined): string | null => {
  const x = first(v);
  return x === null ? null : Buffer.isBuffer(x) ? x.toString('utf8') : x;
};
const all = (v: Entry[string] | undefined): string[] =>
  (v === undefined ? [] : Array.isArray(v) ? v : [v]).map((x) =>
    Buffer.isBuffer(x) ? x.toString('utf8') : x,
  );

/** Opens a connection bound as the service account, runs `fn`, and always closes it. */
export async function withDirectory<T>(
  config: DirectoryConfig,
  fn: (client: Client) => Promise<T>,
  options: { allowPlain?: boolean } = {},
): Promise<T> {
  const url = new URL(config.url);
  if (url.protocol !== 'ldap:' && url.protocol !== 'ldaps:')
    throw new DirectoryError('The address must start with ldap:// or ldaps://');
  // Passwords never cross the network unencrypted, except to a local test directory.
  if (url.protocol === 'ldap:' && !config.startTls && !options.allowPlain)
    throw new DirectoryError('Use ldaps:// or StartTLS so passwords are encrypted');
  const tlsOptions = config.caCert ? { ca: [config.caCert] } : {};
  const client = new Client({
    url: config.url,
    timeout: TIMEOUT_MS,
    connectTimeout: TIMEOUT_MS,
    ...(url.protocol === 'ldaps:' && { tlsOptions }),
  });
  try {
    if (config.startTls) await client.startTLS(tlsOptions);
    await client.bind(config.bindDn, config.bindPassword);
    return await fn(client);
  } catch (err) {
    if (err instanceof DirectoryError) throw err;
    throw new DirectoryError(describe(err));
  } finally {
    await client.unbind().catch(() => {});
  }
}

function describe(err: unknown): string {
  const e = err as { message?: string; code?: string | number };
  if (e.code === 'ECONNREFUSED') return 'The directory refused the connection';
  if (e.code === 'ETIMEDOUT' || /timeout/i.test(e.message ?? ''))
    return 'The directory didn’t answer in time';
  if (/InvalidCredentials|49/.test(`${e.code ?? ''} ${e.message ?? ''}`))
    return 'The service account’s name or password was not accepted';
  return (e.message ?? 'The directory returned an error').slice(0, 300);
}

const userAttributes = (c: DirectoryConfig) => [
  assertAttribute(c.idAttribute),
  assertAttribute(c.loginAttribute),
  assertAttribute(c.emailAttribute),
  assertAttribute(c.nameAttribute),
  'userAccountControl',
];

function toUser(c: DirectoryConfig, e: Entry): DirectoryUser | null {
  const raw = first(e[c.idAttribute]);
  if (raw === null) return null;
  const externalId =
    Buffer.isBuffer(raw) && raw.length === 16 && c.idAttribute.toLowerCase() === 'objectguid'
      ? guidToString(raw)
      : Buffer.isBuffer(raw)
        ? raw.toString('hex')
        : raw;
  const uac = Number(text(e.userAccountControl) ?? 0);
  return {
    dn: e.dn,
    externalId,
    username: text(e[c.loginAttribute]),
    email: text(e[c.emailAttribute])?.trim() || null,
    name: text(e[c.nameAttribute])?.trim() || null,
    disabled: (uac & 2) === 2,
  };
}

const bufferAttributes = (c: DirectoryConfig) =>
  c.idAttribute.toLowerCase() === 'objectguid' ? [c.idAttribute] : [];

/** Finds exactly one person by sign-in name or email; none or several is no match. */
export async function findUser(
  client: Client,
  c: DirectoryConfig,
  identifier: string,
): Promise<DirectoryUser | null> {
  const v = escapeFilterValue(identifier.trim());
  const filter = `(&${assertFilter(c.userFilter)}(|(${assertAttribute(c.loginAttribute)}=${v})(${assertAttribute(c.emailAttribute)}=${v})))`;
  const { searchEntries } = await client.search(c.userBaseDn, {
    scope: 'sub',
    filter,
    attributes: userAttributes(c),
    explicitBufferAttributes: bufferAttributes(c),
    sizeLimit: 2,
  });
  if (searchEntries.length !== 1) return null;
  return toUser(c, searchEntries[0]!);
}

/** Looks a person up by their stable identifier (for linking and sync checks). */
export async function findUserByDn(client: Client, c: DirectoryConfig, dn: string) {
  const { searchEntries } = await client.search(dn, {
    scope: 'base',
    filter: assertFilter(c.userFilter),
    attributes: userAttributes(c),
    explicitBufferAttributes: bufferAttributes(c),
  });
  return searchEntries[0] ? toUser(c, searchEntries[0]) : null;
}

/**
 * Checks someone's directory password. Empty passwords are refused before
 * anything is sent: many directories treat them as an anonymous sign-in
 * that "succeeds".
 */
export async function authenticate(
  c: DirectoryConfig,
  identifier: string,
  password: string,
  options: { allowPlain?: boolean } = {},
): Promise<DirectoryUser | null> {
  if (!password || !identifier.trim() || identifier.length > 254) return null;
  const user = await withDirectory(c, (client) => findUser(client, c, identifier), options);
  if (!user || user.disabled) return null;
  const url = new URL(c.url);
  const tlsOptions = c.caCert ? { ca: [c.caCert] } : {};
  const check = new Client({
    url: c.url,
    timeout: TIMEOUT_MS,
    connectTimeout: TIMEOUT_MS,
    ...(url.protocol === 'ldaps:' && { tlsOptions }),
  });
  try {
    if (c.startTls) await check.startTLS(tlsOptions);
    await check.bind(user.dn, password);
    return user;
  } catch {
    return null;
  } finally {
    await check.unbind().catch(() => {});
  }
}

/** Every person the user filter matches, a page at a time. */
export async function listUsers(client: Client, c: DirectoryConfig): Promise<DirectoryUser[]> {
  const { searchEntries } = await client.search(c.userBaseDn, {
    scope: 'sub',
    filter: assertFilter(c.userFilter),
    attributes: userAttributes(c),
    explicitBufferAttributes: bufferAttributes(c),
    paged: { pageSize: PAGE_SIZE },
  });
  return searchEntries.map((e) => toUser(c, e)).filter((u): u is DirectoryUser => u !== null);
}

export interface GroupIndex {
  /** Group DN (normalized) → name and member DNs (normalized; people or groups). */
  groups: Map<string, { name: string; members: string[] }>;
}

/** All groups under the group base, with their direct members. */
export async function groupIndex(client: Client, c: DirectoryConfig): Promise<GroupIndex> {
  const groups = new Map<string, { name: string; members: string[] }>();
  if (!c.groupBaseDn) return { groups };
  const { searchEntries } = await client.search(c.groupBaseDn, {
    scope: 'sub',
    filter: assertFilter(c.groupFilter),
    attributes: [assertAttribute(c.groupNameAttribute), assertAttribute(c.groupMemberAttribute)],
    paged: { pageSize: PAGE_SIZE },
  });
  for (const e of searchEntries) {
    const name = text(e[c.groupNameAttribute]);
    if (!name) continue;
    groups.set(normalizeDn(e.dn), {
      name,
      members: all(e[c.groupMemberAttribute]).map(normalizeDn),
    });
  }
  return { groups };
}

/**
 * The names of every group someone is in, directly or through groups inside
 * groups (any depth up to a limit; loops are harmless).
 */
export function groupsOf(index: GroupIndex, userDn: string): string[] {
  // Reverse edges: member → groups that list it.
  const parents = new Map<string, string[]>();
  for (const [dn, g] of index.groups) {
    for (const m of g.members) {
      const list = parents.get(m) ?? [];
      list.push(dn);
      parents.set(m, list);
    }
  }
  const found = new Set<string>();
  let frontier = [normalizeDn(userDn)];
  for (let depth = 0; depth < MAX_DEPTH && frontier.length; depth++) {
    const next: string[] = [];
    for (const dn of frontier) {
      for (const g of parents.get(dn) ?? []) {
        if (found.has(g)) continue;
        found.add(g);
        next.push(g);
      }
    }
    frontier = next;
  }
  return [...found].map((dn) => index.groups.get(dn)!.name).sort();
}

/** A connection check for the admin page: counts what the settings find. */
export async function testDirectory(
  c: DirectoryConfig,
  options: { allowPlain?: boolean } = {},
): Promise<{ people: number; groups: number; sample: string[] }> {
  return withDirectory(
    c,
    async (client) => {
      const users = await listUsers(client, c);
      const index = await groupIndex(client, c);
      return {
        people: users.length,
        groups: index.groups.size,
        sample: users.slice(0, 5).map((u) => u.email ?? u.username ?? u.dn),
      };
    },
    options,
  );
}
