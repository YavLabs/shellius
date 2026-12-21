import { useEffect } from 'react';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * One transient message at the bottom centre of the Files page (the upload
 * tray owns the bottom-right corner): "Moved 3 items to logs · Undo".
 * Auto-hides after `duration` ms unless it is an error.
 *   toast { id, text, tone: 'info'|'error', action?: { label, onClick } }
 */
function FilesToast({ toast, onDismiss, duration = 8000 }) {
  useEffect(() => {
    if (!toast || toast.tone === 'error') return undefined;
    const t = setTimeout(onDismiss, duration);
    return () => clearTimeout(t);
  }, [toast, onDismiss, duration]);

  if (!toast) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4 max-md:bottom-20">
      <div
        role={toast.tone === 'error' ? 'alert' : 'status'}
        className={cn(
          'pointer-events-auto flex max-w-lg items-center gap-3 rounded-lg border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg',
          toast.tone === 'error' ? 'border-destructive/40' : 'border-border'
        )}
      >
        <span className={cn('min-w-0 flex-1', toast.tone === 'error' && 'text-destructive')}>{toast.text}</span>
        {toast.action && (
          <button
            type="button"
            onClick={() => {
              toast.action.onClick();
              onDismiss();
            }}
            className="shrink-0 rounded px-1.5 py-0.5 text-sm font-medium text-primary hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {toast.action.label}
          </button>
        )}
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onDismiss}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}

export default FilesToast;
