import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Pencil, Server } from 'lucide-react';
import { pathSegments } from '@/lib/fileTransfer';
import { cn } from '@/lib/utils';

/**
 * server › home › ithadmin › app — every segment navigates on click and is a
 * drop target (data-drop-dir, picked up by useFilesDnd) for uploads and
 * moves. The pencil switches to a typed path.
 *
 *   dropDir / dropEnabled  the segment currently under a drag, and whether it accepts
 */
function FilesBreadcrumb({ serverLabel, path, home, onNavigate, dropDir, dropEnabled }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(path || '');
  const inputRef = useRef(null);
  const listRef = useRef(null);

  useEffect(() => {
    if (!editing) setDraft(path || '');
  }, [path, editing]);
  // Long paths scroll; keep the current folder (the end) in view.
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [path, editing]);
  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  if (editing) {
    return (
      <form
        className="min-w-0 flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          const next = draft.trim();
          setEditing(false);
          if (next && next !== path) onNavigate(next);
        }}
      >
        <input
          ref={inputRef}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setEditing(false);
            }
          }}
          aria-label="Go to path"
          spellCheck={false}
          className="h-8 w-full rounded-md border border-input bg-background px-2.5 font-mono text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
        />
      </form>
    );
  }

  const segments = path ? pathSegments(path) : [];
  const segClass = (seg) =>
    cn(
      'max-w-[16rem] truncate rounded px-1.5 py-0.5 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
      dropDir === seg.path
        ? dropEnabled
          ? 'bg-primary/15 text-foreground ring-1 ring-primary'
          : 'bg-destructive/10 text-destructive ring-1 ring-destructive/40'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground'
    );

  return (
    <nav aria-label="Folder path" className="flex min-w-[14rem] flex-1 basis-[20rem] items-center gap-1">
      {/* The server stays pinned; only the folder segments scroll. Inside the
          scrolling list it was pushed off the left edge on deep paths. */}
      <div className="flex shrink-0 items-center">
          <button
            type="button"
            onClick={() => onNavigate(home || '/')}
            title="Home folder"
            className="flex items-center gap-1.5 rounded px-1.5 py-0.5 text-sm font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Server className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
            <span className="max-w-[12rem] truncate">{serverLabel}</span>
          </button>
      </div>
      <ol ref={listRef} className="no-scrollbar flex min-w-0 items-center overflow-x-auto">
        {segments.map((seg, i) => {
          const last = i === segments.length - 1;
          return (
            <li key={seg.path} className="flex shrink-0 items-center">
              <ChevronRight className="h-3.5 w-3.5 text-muted-foreground/50" aria-hidden="true" />
              <button
                type="button"
                data-drop-dir={seg.path}
                aria-current={last ? 'page' : undefined}
                onClick={() => onNavigate(seg.path)}
                className={cn(segClass(seg), last && dropDir !== seg.path && 'font-medium text-foreground')}
              >
                {seg.name === '/' ? <span className="font-mono">/</span> : seg.name}
              </button>
            </li>
          );
        })}
      </ol>
      <button
        type="button"
        aria-label="Type a path"
        title="Type a path"
        onClick={() => setEditing(true)}
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Pencil className="h-3.5 w-3.5" />
      </button>
    </nav>
  );
}

export default FilesBreadcrumb;
