const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * An ID taken from the address bar, or null if it isn't one. IDs from the URL
 * end up in API paths (`/files/${id}`), so anything else (`../auth/tokens`)
 * must never reach fetch.
 */
export function idParam(value: string | null | undefined): string | null {
  return typeof value === 'string' && UUID.test(value) ? value : null;
}
