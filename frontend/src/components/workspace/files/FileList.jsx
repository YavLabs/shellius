import { Download, File, FileArchive, Folder, Link2, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { formatBytes } from '@/lib/fileTransfer';
import { relativeTime, formatDateTime } from '@/utils/time';

const ICONS = { dir: Folder, file: File, symlink: Link2, other: File };

// Folders first, then by name, case-insensitive (the server sorts the same way).
export function sortEntries(entries) {
  return [...(entries || [])].sort((a, b) => {
    const ad = a.type === 'dir' ? 0 : 1;
    const bd = b.type === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function RowMenu({ entry, canDownload, canModify, onDownload, onDownloadZip, onRename, onDelete }) {
  const isDir = entry.type === 'dir';
  const hasDownload = canDownload && (entry.type === 'file' || isDir);
  if (!hasDownload && !canModify) return null;
  // modal={false}: Rename and Delete open a Dialog from a menu item. A modal
  // Radix menu that hands focus to a Dialog can leave `pointer-events: none`
  // on <body> after the Dialog closes, freezing the whole page until reload.
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Actions for ${entry.name}`}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="flex h-6 w-6 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100"
        >
          <MoreHorizontal className="h-3.5 w-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {hasDownload && !isDir && (
          <DropdownMenuItem onSelect={() => onDownload(entry)}>
            <Download className="mr-2 h-3.5 w-3.5" /> Download
          </DropdownMenuItem>
        )}
        {hasDownload && isDir && (
          <DropdownMenuItem onSelect={() => onDownloadZip(entry)}>
            <FileArchive className="mr-2 h-3.5 w-3.5" /> Download as zip
          </DropdownMenuItem>
        )}
        {canModify && (
          <>
            {hasDownload && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => onRename(entry)}>
              <Pencil className="mr-2 h-3.5 w-3.5" /> Rename
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onDelete(entry)} className="text-destructive focus:text-destructive">
              <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The folder listing. Double-click (or Enter) opens a folder, or downloads a
 * file when downloads are allowed. Row actions live in the "⋯" menu.
 */
function FileList({ entries, canDownload, canModify, onOpen, onDownload, onDownloadZip, onRename, onDelete }) {
  const sorted = sortEntries(entries);
  if (sorted.length === 0) {
    return <p className="px-3 py-6 text-center text-xs text-muted-foreground">This folder is empty.</p>;
  }

  const activate = (entry) => {
    if (entry.type === 'dir') onOpen(entry);
    else if (entry.type === 'file' && canDownload) onDownload(entry);
  };

  return (
    <table className="w-full table-fixed text-xs" aria-label="Files">
      <thead className="sticky top-0 z-[1] bg-card/95 backdrop-blur">
        <tr className="border-b border-border text-left text-[11px] text-muted-foreground">
          <th className="py-1.5 pl-3 font-medium">Name</th>
          <th className="w-16 py-1.5 text-right font-medium">Size</th>
          <th className="w-20 py-1.5 pl-2 font-medium">Modified</th>
          <th className="w-8 py-1.5 pr-2" aria-label="Actions" />
        </tr>
      </thead>
      <tbody className="divide-y divide-border/60">
        {sorted.map((entry) => {
          const Icon = ICONS[entry.type] || File;
          return (
            <tr
              key={entry.path || entry.name}
              tabIndex={0}
              data-entry-type={entry.type}
              onDoubleClick={() => activate(entry)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  activate(entry);
                }
              }}
              className="group cursor-default outline-none hover:bg-accent/50 focus-visible:bg-accent/50"
            >
              <td className="py-1.5 pl-3">
                <span className="flex min-w-0 items-center gap-1.5">
                  <Icon
                    className={entry.type === 'dir' ? 'h-3.5 w-3.5 shrink-0 text-sky-500' : 'h-3.5 w-3.5 shrink-0 text-muted-foreground'}
                    aria-hidden="true"
                  />
                  <span className="truncate text-foreground" title={entry.linkTarget ? `${entry.name} → ${entry.linkTarget}` : entry.name}>
                    {entry.name}
                  </span>
                </span>
              </td>
              <td className="py-1.5 text-right tabular-nums text-muted-foreground">
                {entry.type === 'dir' ? '' : formatBytes(entry.size)}
              </td>
              <td className="truncate py-1.5 pl-2 text-muted-foreground" title={entry.mtime ? formatDateTime(entry.mtime) : ''}>
                {entry.mtime ? relativeTime(entry.mtime) : ''}
              </td>
              <td className="py-1 pr-2">
                <RowMenu
                  entry={entry}
                  canDownload={canDownload}
                  canModify={canModify}
                  onDownload={onDownload}
                  onDownloadZip={onDownloadZip}
                  onRename={onRename}
                  onDelete={onDelete}
                />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export default FileList;
