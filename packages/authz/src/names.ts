/**
 * Characters no name may contain: control characters, and invisible ones
 * that can disguise a name, such as a right-to-left override making
 * "invoice[U+202E]fdp.exe" display as "invoiceexe.pdf" (security review I4):
 * bidi embeddings, overrides and isolates (U+202A–202E, U+2066–2069), the
 * left-to-right and right-to-left marks (U+200E, U+200F), zero-width space
 * (U+200B) and the byte-order mark (U+FEFF).
 *
 * Zero-width joiner and non-joiner (U+200C, U+200D) stay allowed: emoji
 * sequences and several scripts (Persian, the Indic scripts) need them.
 */
const isForbiddenChar = (code: number) =>
  code < 0x20 ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0x200b ||
  code === 0x200e ||
  code === 0x200f ||
  (code >= 0x202a && code <= 0x202e) ||
  (code >= 0x2066 && code <= 0x2069) ||
  code === 0xfeff;

/**
 * Whether a trimmed name is unusable as a file, folder or space name:
 * `.` or `..`, a slash or backslash, or one of the characters above.
 * Colons are fine: clients that can't use them map them on their side.
 */
export function isUnsafeName(trimmed: string): boolean {
  return (
    trimmed === '.' ||
    trimmed === '..' ||
    /[/\\]/.test(trimmed) ||
    [...trimmed].some((c) => isForbiddenChar(c.codePointAt(0)!))
  );
}
