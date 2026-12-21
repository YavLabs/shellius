import { CornerLeftUp } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import FileIcon from '@/components/files/FileIcon';
import { formatBytes } from '@/lib/fileTransfer';
import { relativeTime } from '@/utils/time';
import { cn } from '@/lib/utils';

/** Tailwind grid columns; the parent reads the real count for arrow keys. */
export const GRID_CLASS = 'grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-2 p-3';

/**
 * Grid view: cards with a large type icon, name and size/modified. Same
 * `item` contract as FileListView, so selection, drag and menus are shared.
 */
function FileGridView({ entries, item, upRow, gridRef }) {
  return (
    <ul ref={gridRef} role="listbox" aria-multiselectable="true" aria-label="Files" aria-orientation="horizontal" className={GRID_CLASS}>
      {upRow && (
        <li
          role="presentation"
          data-drop-dir={upRow.dir}
          data-drop-kind="up"
          className={cn(
            'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border p-3 text-muted-foreground transition-colors',
            upRow.dropState === 'ok' ? 'border-primary bg-primary/10 text-foreground' : upRow.dropState === 'no' ? 'bg-destructive/5' : 'hover:bg-accent/30'
          )}
          onDoubleClick={upRow.onOpen}
        >
          <button type="button" onClick={upRow.onOpen} aria-label="Up to parent folder" className="flex flex-col items-center gap-2 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <CornerLeftUp className="h-8 w-8" aria-hidden="true" />
            <span className="font-mono text-xs">..</span>
          </button>
        </li>
      )}
      {entries.map((entry, idx) => {
        const p = item.props(entry, idx);
        return (
          <li
            key={entry.path}
            {...p.root}
            className={cn(
              'group relative flex min-w-0 flex-col rounded-lg border bg-card p-2.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              p.dropState === 'ok' && 'border-primary bg-primary/10',
              p.dropState === 'no' && 'border-destructive/40 bg-destructive/5',
              !p.dropState && (p.selected ? 'border-primary/50 bg-primary/5' : 'border-border hover:bg-accent/30'),
              p.dragging && 'opacity-50'
            )}
          >
            <div className="flex items-start justify-between">
              <span className={cn('transition-opacity', p.selected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')}>
                <Checkbox checked={p.selected} {...p.checkbox} />
              </span>
              <span className="-mr-1 -mt-1">{p.menu}</span>
            </div>
            <div className="flex h-14 items-center justify-center">
              <FileIcon entry={entry} className="h-10 w-10" />
            </div>
            <p className="truncate text-center text-sm text-foreground" title={entry.name}>
              {entry.name}
            </p>
            <p className="truncate text-center text-[11px] text-muted-foreground">
              {entry.type === 'dir' ? 'Folder' : formatBytes(entry.size)}
              {entry.mtime ? ` · ${relativeTime(entry.mtime)}` : ''}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

export default FileGridView;
