/**
 * Where to go after signing in: only paths on this site. Parses the value the
 * way the browser will (the URL parser drops tabs and newlines, so a prefix
 * check alone lets `/\t/evil.example` through) and keeps it only if it stays
 * on `origin`. Returns the path, query and hash, or null.
 */
export function safeNext(
  value: string | string[] | undefined | null,
  origin = 'https://keepbox.invalid',
): string | null {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  // Control characters (incl. tab/CR/LF, which the URL parser strips) and
  // backslashes (which it treats as slashes) have no business in a return path.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== new URL(origin).origin) return null;
  const path = url.pathname + url.search + url.hash;
  if (path.startsWith('//') || path.length > 500) return null;
  return path;
}
