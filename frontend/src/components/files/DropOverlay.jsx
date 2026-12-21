import { Ban, FolderInput, Upload } from 'lucide-react';
import { baseName } from '@/lib/fileTransfer';
import { cn } from '@/lib/utils';

/**
 * Visual feedback while something is dragged over the Files page
 * (state from useFilesDnd):
 *   desktop files, no specific target  full overlay "Drop to upload to /path"
 *   desktop files over a folder         the folder highlights; pill names it
 *   internal move                        pill "Move to logs" (or the reason)
 * pointer-events-none throughout: the overlay never steals the drop.
 */
function DropOverlay({ state, currentDir }) {
  if (!state.active || !state.source) return null;
  const external = state.source === 'external';
  const toFolder = state.dir && state.dir !== currentDir;
  const name = state.dir ? (state.dir === '/' ? '/' : baseName(state.dir)) : '';

  if (external && !toFolder) {
    // The backdrop covers the whole panel edge to edge (its own stacking
    // context, above the rows) so a focused row's ring can't show through in
    // the margin around the dashed box; the box keeps its inset look.
    return (
      <div data-testid="files-drop-overlay" className="pointer-events-none absolute inset-0 isolate z-20 bg-card/90 p-2 backdrop-blur-sm">
        <div
          className={cn(
            'flex h-full w-full flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed text-center',
            state.enabled ? 'border-primary' : 'border-destructive/50'
          )}
        >
          {state.enabled ? <Upload className="h-7 w-7 text-primary" aria-hidden="true" /> : <Ban className="h-7 w-7 text-destructive" aria-hidden="true" />}
          <p className="text-sm font-medium text-foreground">
            {state.enabled ? (
              <>
                Drop to upload to <span className="font-mono">{currentDir}</span>
              </>
            ) : (
              state.reason
            )}
          </p>
          {state.enabled && <p className="text-xs text-muted-foreground">Files and folders. Drop onto a folder to upload into it.</p>}
        </div>
      </div>
    );
  }

  if (!state.dir && !state.reason) return null;
  const Icon = !state.enabled ? Ban : external ? Upload : FolderInput;
  const text = !state.enabled
    ? state.reason
    : external
      ? `Upload to ${name}`
      : `Move to ${name}`;
  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
      <div
        className={cn(
          'flex max-w-md items-center gap-2 rounded-full border bg-popover px-3 py-1.5 text-xs font-medium shadow-lg',
          state.enabled ? 'border-primary/40 text-foreground' : 'border-destructive/40 text-destructive'
        )}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{text}</span>
      </div>
    </div>
  );
}

export default DropOverlay;
