import {
  File,
  FileArchive,
  FileAudio,
  FileCode,
  FileCog,
  FileImage,
  FileKey,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Folder,
  Database,
  Link2,
  FileQuestion,
} from 'lucide-react';
import { entryKind } from '@/lib/files/entries';
import { cn } from '@/lib/utils';

const ICONS = {
  folder: Folder,
  symlink: Link2,
  other: FileQuestion,
  archive: FileArchive,
  image: FileImage,
  video: FileVideo,
  audio: FileAudio,
  code: FileCode,
  config: FileCog,
  text: FileText,
  pdf: FileText,
  sheet: FileSpreadsheet,
  doc: FileText,
  key: FileKey,
  database: Database,
  file: File,
};

/**
 * Type icon by entry kind (lib/files/entries.js). Monochrome like the rest of
 * the app: folders get the one accent the Files panel already uses (sky),
 * everything else stays muted.
 */
function FileIcon({ entry, className }) {
  const kind = entryKind(entry);
  const Icon = ICONS[kind] || File;
  return (
    <Icon
      aria-hidden="true"
      className={cn('shrink-0', kind === 'folder' ? 'text-sky-500' : 'text-muted-foreground', className)}
    />
  );
}

export default FileIcon;
