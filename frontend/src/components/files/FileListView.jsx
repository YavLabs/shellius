import { ArrowDown, ArrowUp, ArrowUpDown, CornerLeftUp } from 'lucide-react';
import { Checkbox } from '@/components/ui/checkbox';
import FileIcon from '@/components/files/FileIcon';
import { formatBytes } from '@/lib/fileTransfer';
import { entryKind, kindLabel, permissionString } from '@/lib/files/entries';
import { relativeTime, formatDateTime } from '@/utils/time';
import { cn } from '@/lib/utils';

const TH = 'px-3 py-2.5 text-left text-xs font-medium uppercase tracking-wider text-muted-foreground select-none';
const TD = 'px-3 py-2 align-middle';

function SortHeader({ label, sortKey, sort, onSort, className }) {
  const active = sort.key === sortKey;
  const Icon = active ? (sort.dir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
  return (
    <th scope="col" aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'} className={cn(TH, className)}>
      <button
        type="button"
        onClick={() => onSort({ key: sortKey, dir: active && sort.dir === 'asc' ? 'desc' : 'asc' })}
        className="-mx-1 inline-flex items-center gap-1 rounded-sm px-1 uppercase tracking-wider transition-colors hover:bg-muted/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {label}
        <Icon className={cn('h-3 w-3', active ? 'text-foreground' : 'text-muted-foreground/40')} aria-hidden="true" />
      </button>
    </th>
  );
}

/**
 * List view: checkbox · type icon + name · size · modified · permissions · ⋯.
 * Pure presentation: selection, keyboard, drag-and-drop and menus are
 * handled by the parent through `item` (see FilesContent).
 */
function FileListView({ entries, item, sort, onSort, allState, onToggleAll, upRow, compact = false }) {
  // `compact` (details pane open): the name keeps its room, Type and Perms go.
  const typeCls = compact ? 'hidden' : 'max-xl:hidden';
  const permCls = compact ? 'hidden' : 'max-lg:hidden';
  return (
    <table role="grid" aria-multiselectable="true" aria-label="Files" aria-rowcount={entries.length + (upRow ? 1 : 0)} className="w-full table-fixed border-collapse text-sm">
      <thead className="sticky top-0 z-[1]">
        <tr className="border-b border-border bg-muted/30 backdrop-blur">
          <th scope="col" className="w-10 px-3 py-2.5 align-middle">
            <div className="flex h-4 items-center">
              <Checkbox
                checked={allState === 'all'}
                indeterminate={allState === 'some'}
                onChange={onToggleAll}
                aria-label="Select all"
                disabled={entries.length === 0}
              />
            </div>
          </th>
          <SortHeader label="Name" sortKey="name" sort={sort} onSort={onSort} />
          <SortHeader label="Size" sortKey="size" sort={sort} onSort={onSort} className="w-24 text-right max-sm:hidden" />
          <SortHeader label="Modified" sortKey="mtime" sort={sort} onSort={onSort} className="w-32 max-md:hidden" />
          <SortHeader label="Type" sortKey="type" sort={sort} onSort={onSort} className={cn('w-32', typeCls)} />
          <th scope="col" className={cn(TH, 'w-28', permCls)}>
            Perms
          </th>
          <th scope="col" className="w-10 px-2 py-2.5" aria-label="Actions" />
        </tr>
      </thead>
      <tbody>
        {upRow && (
          <tr
            data-drop-dir={upRow.dir}
            data-drop-kind="up"
            onDoubleClick={upRow.onOpen}
            className={cn(
              'cursor-default border-b border-border text-muted-foreground transition-colors',
              upRow.dropState === 'ok' ? 'bg-primary/10 ring-1 ring-inset ring-primary' : upRow.dropState === 'no' ? 'bg-destructive/5' : 'hover:bg-accent/30'
            )}
          >
            <td className={TD} />
            <td className={TD}>
              <button
                type="button"
                onClick={upRow.onOpen}
                className="inline-flex items-center gap-2 rounded px-1 text-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="Up to parent folder"
              >
                <CornerLeftUp className="h-4 w-4" aria-hidden="true" />
                <span className="font-mono">..</span>
              </button>
            </td>
            {/* Same cells (and hide rules) as the header: a colSpan here would
                add phantom columns under table-fixed when some are hidden. */}
            <td className={cn(TD, 'max-sm:hidden')} />
            <td className={cn(TD, 'max-md:hidden')} />
            <td className={cn(TD, typeCls)} />
            <td className={cn(TD, permCls)} />
            <td className="px-2 py-1" />
          </tr>
        )}
        {entries.map((entry, idx) => {
          const p = item.props(entry, idx);
          const kind = entryKind(entry);
          return (
            <tr
              key={entry.path}
              {...p.root}
              aria-rowindex={idx + 1 + (upRow ? 1 : 0)}
              className={cn(
                'group border-b border-border transition-colors last:border-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
                p.dropState === 'ok' && 'bg-primary/10 ring-1 ring-inset ring-primary',
                p.dropState === 'no' && 'bg-destructive/5',
                !p.dropState && (p.selected ? 'bg-primary/5' : 'hover:bg-accent/30'),
                p.dragging && 'opacity-50'
              )}
            >
              <td className={TD}>
                <div className="flex h-4 items-center">
                  <Checkbox checked={p.selected} {...p.checkbox} />
                </div>
              </td>
              <td className={TD}>
                <span className="flex min-w-0 items-center gap-2">
                  <FileIcon entry={entry} className="h-4 w-4" />
                  <span className="truncate text-foreground" title={entry.linkTarget ? `${entry.name} → ${entry.linkTarget}` : entry.name}>
                    {entry.name}
                  </span>
                </span>
              </td>
              <td className={cn(TD, 'text-right tabular-nums text-muted-foreground max-sm:hidden')}>
                {entry.type === 'dir' ? '—' : formatBytes(entry.size)}
              </td>
              <td className={cn(TD, 'truncate text-muted-foreground max-md:hidden')} title={entry.mtime ? formatDateTime(entry.mtime) : ''}>
                {entry.mtime ? relativeTime(entry.mtime) : ''}
              </td>
              <td className={cn(TD, 'truncate text-muted-foreground', typeCls)}>{kindLabel(kind)}</td>
              <td className={cn(TD, 'font-mono text-xs text-muted-foreground', permCls)} title={permissionString(entry.mode, entry.type)}>
                {entry.mode || ''}
              </td>
              <td className="px-2 py-1 align-middle">{p.menu}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export default FileListView;
