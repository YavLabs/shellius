import { useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { pathSegments } from '@/lib/fileTransfer';

/**
 * Breadcrumb of the current folder. Click a segment to go there; click the
 * empty part of the bar (or press Enter on it) to type a path instead.
 */
function PathBar({ path, onNavigate, disabled = false }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(path || '');
  const inputRef = useRef(null);

  useEffect(() => {
    if (!editing) setDraft(path || '');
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
              setEditing(false);
            }
          }}
          aria-label="Path"
          spellCheck={false}
          className="h-7 w-full rounded-md border border-border bg-background px-2 font-mono text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        />
      </form>
    );
  }

  const segments = path ? pathSegments(path) : [];
  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-label="Edit path"
      title="Click to type a path"
      onClick={(e) => {
        if (!disabled && e.target === e.currentTarget) setEditing(true);
      }}
      onKeyDown={(e) => {
        if (!disabled && e.key === 'Enter' && e.target === e.currentTarget) setEditing(true);
      }}
      className="no-scrollbar flex h-7 min-w-0 flex-1 cursor-text items-center overflow-x-auto rounded-md border border-transparent px-1 hover:border-border"
    >
      {segments.map((seg, i) => (
        <span key={seg.path} className="flex shrink-0 items-center">
          {i > 1 && <ChevronRight className="h-3 w-3 text-muted-foreground/60" aria-hidden="true" />}
          <button
            type="button"
            disabled={disabled}
            onClick={() => onNavigate(seg.path)}
            className="rounded px-1 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none"
          >
            {seg.name}
          </button>
        </span>
      ))}
    </div>
  );
}

export default PathBar;
