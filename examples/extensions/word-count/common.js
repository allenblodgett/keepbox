/* global cloud, document */
// Shared by the example's pages. The SDK (sdk-v1.js) is a copy of
// https://YOUR-Keepbox/extensions/sdk/v1.js, or load it from there.
export function count(text) {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  const lines = text ? text.split(/\r?\n/).length : 0;
  return { words, lines, characters: text.length };
}

export async function readText(id) {
  const res = await cloud.api(`/files/${id}/content`);
  if (!res.ok) throw new Error(`Couldn’t read the file (${res.status})`);
  return res.text();
}

export function show(html) {
  document.getElementById('out').innerHTML = html;
}

export const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
