import {
  ArrowDownWideNarrow,
  ArrowUp,
  ArrowUpNarrowWide,
  Check,
  ChevronDown,
  FolderPlus,
  FolderUp,
  LayoutGrid,
  List,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Upload,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import ActionButton from '@/components/files/ActionButton';
import { SORT_KEYS } from '@/lib/files/entries';
import { cn } from '@/lib/utils';

function MenuReason({ reason }) {
  return reason ? <span className="mt-0.5 block text-[11px] leading-4 text-muted-foreground">{reason}</span> : null;
}

/**
 * Filter in folder · Sort ▾ · list/grid · + New ▾ · refresh · details.
 * `actions` = { newFolder, upload, uploadFolder } → { enabled, reason }.
 */
function FilesPageToolbar({
  filter,
  onFilter,
  sort,
  onSort,
  view,
  onView,
  actions,
  onNewFolder,
  onUpload,
  onUploadFolder,
  onRefresh,
  refreshing,
  onUp,
  atRoot,
  detailsOpen,
  onToggleDetails,
  filterRef,
}) {
  const SortIcon = sort.dir === 'asc' ? ArrowUpNarrowWide : ArrowDownWideNarrow;
  const sortLabel = SORT_KEYS.find((k) => k.value === sort.key)?.label || 'Name';
  const anyNew = actions.newFolder.enabled || actions.upload.enabled;

  return (
    <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label="Folder actions">
      <ActionButton icon={ArrowUp} label="Up one folder (Backspace)" iconOnly variant="ghost" onClick={onUp} disabled={atRoot} reason="Already at /" />
      <div className="relative min-w-[10rem] max-w-xs flex-1">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <input
          ref={filterRef}
          type="search"
          value={filter}
          onChange={(e) => onFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && filter) {
              e.stopPropagation();
              onFilter('');
            }
          }}
          placeholder="Filter in folder"
          aria-label="Filter in folder"
          className="h-8 w-full rounded-md border border-input bg-background pl-8 pr-7 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring [&::-webkit-search-cancel-button]:hidden"
        />
        {filter && (
          <button
            type="button"
            aria-label="Clear filter"
            onClick={() => onFilter('')}
            className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:text-foreground"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>

      <div className="ml-auto flex items-center gap-1.5">
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`Sort by ${sortLabel}, ${sort.dir === 'asc' ? 'ascending' : 'descending'}`}
              className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-background px-2.5 text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <SortIcon className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
              <span className="max-sm:hidden">{sortLabel}</span>
              <ChevronDown className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Sort by</DropdownMenuLabel>
            {SORT_KEYS.map((k) => (
              <DropdownMenuItem key={k.value} onSelect={() => onSort({ key: k.value, dir: sort.dir })}>
                <Check className={cn('mr-2 h-3.5 w-3.5', sort.key === k.value ? 'opacity-100' : 'opacity-0')} />
                {k.label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onSort({ key: sort.key, dir: 'asc' })}>
              <Check className={cn('mr-2 h-3.5 w-3.5', sort.dir === 'asc' ? 'opacity-100' : 'opacity-0')} /> Ascending
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onSort({ key: sort.key, dir: 'desc' })}>
              <Check className={cn('mr-2 h-3.5 w-3.5', sort.dir === 'desc' ? 'opacity-100' : 'opacity-0')} /> Descending
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="inline-flex h-8 items-center rounded-md border border-border bg-background p-0.5" role="group" aria-label="View">
          {[
            { value: 'list', icon: List, label: 'List view' },
            { value: 'grid', icon: LayoutGrid, label: 'Grid view' },
          ].map(({ value, icon: Icon, label }) => (
            <button
              key={value}
              type="button"
              aria-label={label}
              aria-pressed={view === value}
              title={label}
              onClick={() => onView(value)}
              className={cn(
                'flex h-6 w-7 items-center justify-center rounded transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                view === value ? 'bg-accent text-foreground' : 'text-muted-foreground hover:text-foreground'
              )}
            >
              <Icon className="h-3.5 w-3.5" />
            </button>
          ))}
        </div>

        <ActionButton icon={RefreshCw} label="Refresh" iconOnly variant="ghost" onClick={onRefresh} className={cn(refreshing && '[&_svg]:animate-spin')} />

        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(
                'inline-flex h-8 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                anyNew ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'border border-border bg-background text-foreground hover:bg-accent'
              )}
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              New
              <ChevronDown className="h-3 w-3 opacity-70" aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">
            <DropdownMenuItem disabled={!actions.newFolder.enabled} onSelect={onNewFolder} className="items-start">
              <FolderPlus className="mr-2 mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                New folder
                <MenuReason reason={actions.newFolder.reason} />
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!actions.upload.enabled} onSelect={onUpload} className="items-start">
              <Upload className="mr-2 mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Upload files
                <MenuReason reason={actions.upload.reason} />
              </span>
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!actions.uploadFolder.enabled} onSelect={onUploadFolder} className="items-start">
              <FolderUp className="mr-2 mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                Upload folder
                <MenuReason reason={actions.uploadFolder.reason} />
              </span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        <ActionButton
          icon={PanelRight}
          label={detailsOpen ? 'Hide details' : 'Show details'}
          iconOnly
          variant="ghost"
          aria-pressed={detailsOpen}
          onClick={onToggleDetails}
          className={cn(detailsOpen && 'bg-accent text-foreground')}
        />
      </div>
    </div>
  );
}

export default FilesPageToolbar;
