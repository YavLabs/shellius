import { Fragment } from 'react';
import {
  ClipboardCopy,
  Download,
  FileArchive,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Info,
  Lock,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from 'lucide-react';
import { ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';

const ICONS = {
  open: FolderOpen,
  download: Download,
  downloadZip: FileArchive,
  move: FolderInput,
  rename: Pencil,
  delete: Trash2,
  copyPath: ClipboardCopy,
  details: Info,
  newFolder: FolderPlus,
  upload: Upload,
  uploadFolder: FolderUp,
  refresh: RefreshCw,
};

/**
 * Renders a contextMenuModel (lib/files/actions.js) with either the
 * right-click primitives or the "⋯" dropdown primitives, so both menus have
 * the same items, order, shortcuts and disabled reasons. Disabled items show
 * their reason as a second line (a disabled Radix item gets no hover, so a
 * tooltip would never appear).
 */
export function MenuGroups({ groups, onSelect, variant = 'context' }) {
  const Item = variant === 'context' ? ContextMenuItem : DropdownMenuItem;
  const Separator = variant === 'context' ? ContextMenuSeparator : DropdownMenuSeparator;
  const Shortcut = variant === 'context' ? ContextMenuShortcut : DropdownMenuShortcut;
  // A reason shared by several disabled items (e.g. "Download only: …") is
  // said once under the menu instead of under every item.
  const counts = new Map();
  groups.flat().forEach((it) => !it.enabled && it.reason && counts.set(it.reason, (counts.get(it.reason) || 0) + 1));
  const shared = [...counts].filter(([, n]) => n > 1).map(([r]) => r);
  const items = groups.map((group, gi) => (
    <Fragment key={gi}>
      {gi > 0 && <Separator />}
      {group.map((it) => {
        const Icon = it.id === 'open' && it.label === 'Download' ? Download : ICONS[it.id];
        return (
          <Item
            key={it.id}
            disabled={!it.enabled}
            onSelect={() => onSelect(it.id)}
            data-action={it.id}
            className={cn('items-start', it.destructive && 'text-destructive focus:bg-destructive/10 focus:text-destructive')}
          >
            {Icon && <Icon className="mr-2 mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              {it.label}
              {!it.enabled && it.reason && !shared.includes(it.reason) && (
                <span className="mt-0.5 block max-w-[15rem] text-[11px] leading-4 text-muted-foreground">{it.reason}</span>
              )}
            </span>
            {it.shortcut && it.enabled && <Shortcut>{it.shortcut}</Shortcut>}
          </Item>
        );
      })}
    </Fragment>
  ));
  return (
    <>
      {items}
      {shared.map((reason) => (
        <p key={reason} className="flex max-w-[15rem] items-start gap-1.5 px-2 pb-1 pt-2 text-[11px] leading-4 text-muted-foreground">
          <Lock className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
          {reason}
        </p>
      ))}
    </>
  );
}

/**
 * The "⋯" button on a row/card: the same menu as right-click, reachable by
 * keyboard and on touch devices (no drag-and-drop there — menus instead).
 * `onOpen` lets the page make the row part of the selection first.
 */
export function ItemMenuButton({ entry, groups, onOpenChange, onSelect }) {
  // modal={false}: a modal Radix menu that hands focus to a Dialog can leave
  // `pointer-events: none` on <body> after the Dialog closes (see FileList.jsx).
  return (
    <DropdownMenu modal={false} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`Actions for ${entry.name}`}
          tabIndex={-1}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          draggable={false}
          className="flex h-7 w-7 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 group-focus-within:opacity-100 data-[state=open]:opacity-100 [@media(hover:none)]:opacity-100"
        >
          <MoreHorizontal className="h-4 w-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56" onClick={(e) => e.stopPropagation()}>
        <MenuGroups groups={groups} onSelect={onSelect} variant="dropdown" />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
