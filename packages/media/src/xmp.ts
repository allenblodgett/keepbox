/**
 * XMP sidecars for exports (CLOUD-26): what people added in Keepbox (title,
 * caption, rating, tags, who's in the picture) in the standard places
 * Lightroom, darktable, digiKam, Photo Mechanic and exiftool read.
 * The original file is never changed.
 */
export interface SidecarFields {
  title?: string | null;
  description?: string | null;
  /** 0–5 stars (0 is left out). */
  rating?: number;
  tags?: string[];
  /** Names of the people in the picture. */
  people?: string[];
}

const escape = (s: string) =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // Characters XML 1.0 can't hold at all.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

const langAlt = (tag: string, value: string) =>
  `   <${tag}>\n    <rdf:Alt>\n     <rdf:li xml:lang="x-default">${escape(value)}</rdf:li>\n    </rdf:Alt>\n   </${tag}>`;
const bag = (tag: string, values: string[]) =>
  `   <${tag}>\n    <rdf:Bag>\n${values.map((v) => `     <rdf:li>${escape(v)}</rdf:li>`).join('\n')}\n    </rdf:Bag>\n   </${tag}>`;

/** Whether there's anything worth writing. */
export const hasSidecarFields = (f: SidecarFields) =>
  !!(f.title || f.description || (f.rating ?? 0) > 0 || f.tags?.length || f.people?.length);

/** The XMP packet's byte-order mark (written as a code so tools keep it visible). */
const BOM = String.fromCharCode(0xfeff);

export function buildXmp(f: SidecarFields): string {
  const props: string[] = [];
  if (f.title) props.push(langAlt('dc:title', f.title));
  if (f.description) props.push(langAlt('dc:description', f.description));
  const subjects = [...new Set([...(f.tags ?? []), ...(f.people ?? [])])];
  if (subjects.length) props.push(bag('dc:subject', subjects));
  if (f.people?.length) props.push(bag('Iptc4xmpExt:PersonInImage', f.people));
  const rating = Math.round(Math.min(Math.max(f.rating ?? 0, 0), 5));
  const attrs = rating > 0 ? `\n    xmp:Rating="${rating}"` : '';
  return `<?xpacket begin="${BOM}" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Keepbox">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:dc="http://purl.org/dc/elements/1.1/"
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:Iptc4xmpExt="http://iptc.org/std/Iptc4xmpExt/2008-02-29/"${attrs}>
${props.join('\n')}
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>
`;
}

/** The sidecar's name next to a file: "IMG_1234.CR3" → "IMG_1234.xmp" (Adobe's convention). */
export const sidecarName = (path: string) => path.replace(/\.[^./]+$/, '') + '.xmp';
