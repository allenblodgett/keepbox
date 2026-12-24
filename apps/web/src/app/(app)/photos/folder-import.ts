/** A file picked or dropped for Photos, with the folder it came from (if any). */
export interface PickedFile {
  file: File;
  /** The folder it was in, relative to what was picked ("Trip/Day 2"), or '' for loose files. */
  folder: string;
}

const MEDIA_EXT =
  /\.(jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|dng|3fr|arw|cr2|cr3|crw|erf|fff|iiq|kdc|mef|mos|mrw|nef|nrw|orf|pef|raf|raw|rw2|rwl|sr2|srf|srw|x3f|mp4|m4v|mov|mkv|avi|webm|mts|m2ts|3gp|xmp)$/i;

/** Photos, videos, RAW files and XMP sidecars: what a Photos import takes. */
export const isPhotoFile = (f: File) =>
  f.type.startsWith('image/') || f.type.startsWith('video/') || MEDIA_EXT.test(f.name);

/** Files from a folder picker (`webkitdirectory`): their folder comes from the relative path. */
export function fromPicker(files: File[]): PickedFile[] {
  return files.map((file) => {
    const parts = (file.webkitRelativePath || file.name).split('/');
    return { file, folder: parts.slice(0, -1).join('/') };
  });
}

/** Files from a drop, walking into dropped folders (all browsers support entries). */
export async function fromDrop(items: DataTransferItemList): Promise<PickedFile[]> {
  const entries = [...items]
    .filter((i) => i.kind === 'file')
    .map((i) => i.webkitGetAsEntry())
    .filter((e): e is FileSystemEntry => !!e);
  const out: PickedFile[] = [];
  const walk = async (entry: FileSystemEntry, folder: string): Promise<void> => {
    if (entry.isFile) {
      const file = await new Promise<File>((resolve, reject) =>
        (entry as FileSystemFileEntry).file(resolve, reject),
      );
      out.push({ file, folder });
      return;
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const path = folder ? `${folder}/${entry.name}` : entry.name;
    // readEntries returns batches (about 100 at a time) until it returns none.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
        reader.readEntries(resolve, reject),
      );
      if (!batch.length) break;
      for (const child of batch) await walk(child, path);
    }
  };
  for (const e of entries) await walk(e, '');
  return out;
}

/** An album title for a folder path: its own name ("Trip/Day 2" → "Day 2"). */
export const albumTitle = (folder: string) => folder.split('/').filter(Boolean).pop() ?? folder;
