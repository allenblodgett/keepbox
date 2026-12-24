export interface Space {
  id: string;
  kind: 'personal' | 'team';
  name: string;
  role: 'viewer' | 'commenter' | 'editor' | 'owner';
  /** The page the space opens on (CLOUD-65), if it has one. */
  homePageId?: string | null;
}

export interface FileNode {
  id: string;
  spaceId: string;
  parentId: string | null;
  kind: 'folder' | 'file';
  name: string;
  size: number | null;
  mimeType: string | null;
  /** Changes with every new version (thumbnail cache key). */
  currentVersionId?: string | null;
  updatedAt: string;
  /** When the content last changed (its original time if the uploader gave one). */
  modifiedAt: string;
  trashedAt: string | null;
}

export type FileKind =
  | 'folder'
  | 'image'
  | 'video'
  | 'audio'
  | 'pdf'
  | 'text'
  | 'sheet'
  | 'doc'
  | 'slides'
  | 'archive'
  | 'code'
  | 'other';

const EXT: Record<string, FileKind> = {
  jpg: 'image',
  jpeg: 'image',
  png: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  heic: 'image',
  heif: 'image',
  svg: 'image',
  bmp: 'image',
  tif: 'image',
  tiff: 'image',
  dng: 'image',
  cr2: 'image',
  cr3: 'image',
  nef: 'image',
  arw: 'image',
  mp4: 'video',
  mov: 'video',
  m4v: 'video',
  webm: 'video',
  mkv: 'video',
  avi: 'video',
  mp3: 'audio',
  m4a: 'audio',
  wav: 'audio',
  flac: 'audio',
  ogg: 'audio',
  aac: 'audio',
  pdf: 'pdf',
  txt: 'text',
  md: 'text',
  log: 'text',
  rtf: 'text',
  csv: 'sheet',
  tsv: 'sheet',
  xls: 'sheet',
  xlsx: 'sheet',
  ods: 'sheet',
  numbers: 'sheet',
  doc: 'doc',
  docx: 'doc',
  odt: 'doc',
  pages: 'doc',
  ppt: 'slides',
  pptx: 'slides',
  odp: 'slides',
  key: 'slides',
  zip: 'archive',
  tar: 'archive',
  gz: 'archive',
  tgz: 'archive',
  '7z': 'archive',
  rar: 'archive',
  dmg: 'archive',
  js: 'code',
  ts: 'code',
  tsx: 'code',
  jsx: 'code',
  json: 'code',
  html: 'code',
  css: 'code',
  py: 'code',
  go: 'code',
  rs: 'code',
  java: 'code',
  sh: 'code',
  yml: 'code',
  yaml: 'code',
  toml: 'code',
  sql: 'code',
  xml: 'code',
};

export function fileKind(node: Pick<FileNode, 'kind' | 'name' | 'mimeType'>): FileKind {
  if (node.kind === 'folder') return 'folder';
  const ext = node.name.includes('.') ? node.name.split('.').pop()!.toLowerCase() : '';
  if (EXT[ext]) return EXT[ext];
  const mime = node.mimeType ?? '';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/')) return 'text';
  return 'other';
}

/** Images the browser can show directly (thumbnails and the viewer). RAW and HEIC need CLOUD-24. */
export function isBrowserImage(node: Pick<FileNode, 'name' | 'mimeType'>): boolean {
  const mime = node.mimeType ?? '';
  return (
    /^image\/(png|jpeg|gif|webp|avif)$/.test(mime) ||
    /\.(png|jpe?g|gif|webp|avif)$/i.test(node.name)
  );
}

/** Can this be shown in the in-browser viewer? */
export function previewable(node: FileNode): 'image' | 'video' | 'audio' | 'pdf' | 'text' | null {
  if (node.kind !== 'file') return null;
  const kind = fileKind(node);
  if (kind === 'image') return isBrowserImage(node) ? 'image' : null;
  if (kind === 'video' || kind === 'audio' || kind === 'pdf') return kind;
  if (kind === 'text' || kind === 'code' || (kind === 'sheet' && /\.(csv|tsv)$/i.test(node.name)))
    return 'text';
  return null;
}

export const contentUrl = (id: string, opts: { inline?: boolean; version?: string } = {}) => {
  const qs = new URLSearchParams();
  if (opts.inline) qs.set('inline', 'true');
  if (opts.version) qs.set('version', opts.version);
  const q = qs.toString();
  return `/api/v1/files/${id}/content${q ? `?${q}` : ''}`;
};

/** Files the server can make a thumbnail of (CLOUD-59): photos, videos, PDFs and office documents. */
export function hasThumbnail(node: Pick<FileNode, 'kind' | 'name' | 'mimeType'>): boolean {
  if (node.kind !== 'file') return false;
  const mime = node.mimeType ?? '';
  return (
    /\.(jpe?g|png|gif|webp|avif|tiff?|bmp|heic|heif|3fr|arw|cr2|cr3|crw|dng|erf|nef|nrw|orf|pef|raf|raw|rw2|rwl|sr2|srf|srw|x3f|mp4|m4v|mov|webm|mkv|avi|3gp|mts|m2ts|pdf|docx?|odt|rtf|xlsx?|ods|pptx?|odp|odg)$/i.test(
      node.name,
    ) ||
    /^image\/(?!svg)/.test(mime) ||
    mime.startsWith('video/') ||
    mime === 'application/pdf'
  );
}

export const thumbnailUrl = (node: Pick<FileNode, 'id' | 'currentVersionId'>) =>
  `/api/v1/files/${node.id}/thumbnail${node.currentVersionId ? `?v=${node.currentVersionId}` : ''}`;
