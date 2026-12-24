import type { JsonNode, PageDoc } from './types';

/**
 * A page as Markdown (CommonMark plus GitHub tables and task lists). Embedded
 * files, folders and albums become links back to Keepbox.
 */
export function toMarkdown(title: string, doc: PageDoc, origin = ''): string {
  const out: string[] = [`# ${title}`, ''];
  for (const block of doc.content ?? []) out.push(...blockMd(block, '', origin), '');
  return `${out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()}\n`;
}

/** An attribute as text (attributes come from stored JSON). */
const str = (v: unknown, fallback = ''): string =>
  typeof v === 'string' ? v : typeof v === 'number' ? v.toString() : fallback;

const escape = (s: string) => s.replace(/([\\`*_[\]#<>|])/g, '\\$1');

function inline(nodes: JsonNode[] | undefined, origin: string): string {
  return (nodes ?? [])
    .map((n) => {
      if (n.type === 'hardBreak') return '  \n';
      if (n.type !== 'text') return '';
      let t = n.text ?? '';
      const marks = new Set((n.marks ?? []).map((m) => m.type));
      if (marks.has('code')) t = `\`${t.replace(/`/g, '\\`')}\``;
      else t = escape(t);
      if (marks.has('bold')) t = `**${t}**`;
      if (marks.has('italic')) t = `*${t}*`;
      if (marks.has('strike')) t = `~~${t}~~`;
      const link = n.marks?.find((m) => m.type === 'link');
      if (link) t = `[${t}](${absolute(str(link.attrs?.href, ''), origin)})`;
      return t;
    })
    .join('');
}

const absolute = (href: string, origin: string) =>
  href.startsWith('/') ? `${origin}${href}` : href;

function blockMd(n: JsonNode, indent: string, origin: string): string[] {
  const a = n.attrs ?? {};
  switch (n.type) {
    case 'paragraph':
      return [indent + inline(n.content, origin)];
    case 'heading':
      return [`${'#'.repeat(Math.min(6, Number(a.level ?? 1) + 1))} ${inline(n.content, origin)}`];
    case 'blockquote':
      return (n.content ?? []).flatMap((c) => blockMd(c, '', origin)).map((l) => `> ${l}`);
    case 'codeBlock':
      return [
        '```' + str(a.language, ''),
        (n.content ?? []).map((c) => c.text ?? '').join(''),
        '```',
      ];
    case 'horizontalRule':
      return ['---'];
    case 'bulletList':
    case 'orderedList':
    case 'taskList':
      return (n.content ?? []).flatMap((item, i) => {
        const marker =
          n.type === 'orderedList'
            ? `${i + 1}.`
            : n.type === 'taskList'
              ? `- [${item.attrs?.checked ? 'x' : ' '}]`
              : '-';
        const [first, ...rest] = item.content ?? [];
        const lines = [`${indent}${marker} ${first ? inline(first.content, origin) : ''}`];
        for (const c of rest) lines.push(...blockMd(c, `${indent}  `, origin));
        return lines;
      });
    case 'table': {
      const rows = (n.content ?? []).map((row) =>
        (row.content ?? []).map((cell) =>
          (cell.content ?? []).map((p) => inline(p.content, origin)).join(' '),
        ),
      );
      if (rows.length === 0) return [];
      const width = Math.max(...rows.map((r) => r.length));
      const line = (r: string[]) =>
        `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
      return [line(rows[0]!), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)];
    }
    case 'image':
      return [`![${escape(str(a.alt, ''))}](${absolute(str(a.src, ''), origin)})`];
    case 'callout':
      return (n.content ?? []).flatMap((c) => blockMd(c, '', origin)).map((l) => `> ${l}`);
    case 'keepboxFile':
      return [`[${escape(str(a.name, 'File'))}](${origin}/files?open=${str(a.id)})`];
    case 'keepboxFolder':
      return [
        `[📁 ${escape(str(a.name, 'Folder'))}](${origin}/files?space=${str(a.spaceId)}${a.id ? `&folder=${str(a.id)}` : ''})`,
      ];
    case 'keepboxAlbum':
      return [`[🖼 ${escape(str(a.title, 'Album'))}](${origin}/photos/albums/${str(a.id)})`];
    default:
      return n.content ? (n.content ?? []).flatMap((c) => blockMd(c, indent, origin)) : [];
  }
}

/** A page as a standalone HTML document (the editor's HTML, with a title and light styles). */
export function toHtmlDocument(title: string, bodyHtml: string, origin = ''): string {
  const esc = (s: string) =>
    s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const body = bodyHtml.replace(/(href|src)="\//g, `$1="${origin}/`);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
body{font:16px/1.6 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px;color:#1b2230}
img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #ccd;padding:4px 8px}
blockquote,.callout{border-left:3px solid #0d9488;margin:0;padding:4px 12px;background:#f3f7f7}
pre{background:#f0f2f5;padding:12px;overflow:auto}
</style>
</head>
<body>
<h1>${esc(title)}</h1>
${body}
</body>
</html>
`;
}

/** Saves text as a file in the browser. */
export function saveText(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A title made safe as a file name. */
export const fileNameFor = (title: string) =>
  title
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'Page';
