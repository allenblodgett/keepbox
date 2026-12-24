import {
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileImage,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Presentation,
  type LucideIcon,
} from 'lucide-react';
import type { FileKind } from '../app/(app)/files/types';

const ICONS: Record<FileKind, { icon: LucideIcon; color: string }> = {
  folder: { icon: Folder, color: '#2bb3a3' },
  image: { icon: FileImage, color: '#8b5cf6' },
  video: { icon: FileVideo, color: '#ec4899' },
  audio: { icon: FileAudio, color: '#f59e0b' },
  pdf: { icon: FileText, color: '#ef4444' },
  text: { icon: FileText, color: '#64748b' },
  sheet: { icon: FileSpreadsheet, color: '#16a34a' },
  doc: { icon: FileText, color: '#2563eb' },
  slides: { icon: Presentation, color: '#ea580c' },
  archive: { icon: FileArchive, color: '#a16207' },
  code: { icon: FileCode, color: '#0891b2' },
  other: { icon: File, color: '#64748b' },
};

export function FileIcon({
  kind,
  size = 20,
  className,
}: {
  kind: FileKind;
  size?: number;
  className?: string;
}) {
  const { icon: Icon, color } = ICONS[kind];
  return (
    <Icon
      size={size}
      color={color}
      strokeWidth={kind === 'folder' ? 0 : 1.6}
      fill={kind === 'folder' ? color : 'none'}
      className={className}
      aria-hidden="true"
    />
  );
}
