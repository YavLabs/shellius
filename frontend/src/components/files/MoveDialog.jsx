import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, CornerLeftUp, Folder, Loader2 } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { listFiles } from '@/services/fileTransferService';
import { parentPath, pathSegments } from '@/lib/fileTransfer';
import { filesErrorMessage as fileErrorMessage } from '@/lib/files/errors';
import { moveTargetState } from '@/lib/files/dnd';
import { cn } from '@/lib/utils';

/**
 * "Move to…" — the keyboard and screen-reader alternative to dragging. A
 * small folder browser (folders only) over the same session; "Move here"
 * is disabled with the reason when the target is invalid (the folder itself,
 * a child of it, or where the items already are).
 */
function MoveDialog({ open, sessionId, paths, startDir, onClose, onMove }) {
  const [dir, setDir] = useState(startDir || '/');
  const [folders, setFolders] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (path) => {
      setLoading(true);
      setError('');
      try {
        const data = await listFiles(sessionId, path);
        setDir(data.path);
        setFolders((data.entries || []).filter((e) => e.type === 'dir'));
      } catch (err) {
        setError(fileErrorMessage(err, 'Could not open this folder.'));
      } finally {
        setLoading(false);
      }
    },
    [sessionId]
  );

  useEffect(() => {
    if (open) {
      setBusy(false);
      load(startDir || '/');
    }
  }, [open, startDir, load]);

  const verdict = moveTargetState(paths || [], dir);
  const n = paths?.length || 0;

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>
            Move {n === 1 ? '1 item' : `${n} items`} to…
          </DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-2">
          <nav aria-label="Destination path" className="no-scrollbar flex items-center overflow-x-auto rounded-md border border-border px-1 py-1">
            {pathSegments(dir).map((seg, i) => (
              <span key={seg.path} className="flex shrink-0 items-center">
                {i > 1 && <ChevronRight className="h-3 w-3 text-muted-foreground/60" aria-hidden="true" />}
                <button
                  type="button"
                  onClick={() => load(seg.path)}
                  className="rounded px-1 font-mono text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {seg.name}
                </button>
              </span>
            ))}
          </nav>
          <div className="h-64 overflow-y-auto rounded-md border border-border" aria-busy={loading}>
            {loading ? (
              <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
                <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> Loading…
              </div>
            ) : error ? (
              <p className="p-3 text-xs text-destructive" role="alert">
                {error}
              </p>
            ) : (
              <ul role="listbox" aria-label="Folders" className="divide-y divide-border/60">
                {dir !== '/' && (
                  <li>
                    <button
                      type="button"
                      onClick={() => load(parentPath(dir))}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-muted-foreground hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:outline-none"
                    >
                      <CornerLeftUp className="h-4 w-4" aria-hidden="true" /> <span className="font-mono">..</span>
                    </button>
                  </li>
                )}
                {folders.length === 0 && <li className="px-3 py-6 text-center text-xs text-muted-foreground">No folders here.</li>}
                {folders.map((f) => {
                  const own = (paths || []).includes(f.path);
                  return (
                    <li key={f.path} role="option" aria-selected={false}>
                      <button
                        type="button"
                        disabled={own}
                        onClick={() => load(f.path)}
                        title={own ? 'This is one of the items being moved' : `Open ${f.name}`}
                        className={cn(
                          'flex w-full items-center gap-2 px-3 py-2 text-left text-sm text-foreground hover:bg-accent/40 focus-visible:bg-accent/40 focus-visible:outline-none',
                          own && 'cursor-not-allowed opacity-50'
                        )}
                      >
                        <Folder className="h-4 w-4 shrink-0 text-sky-500" aria-hidden="true" />
                        <span className="truncate">{f.name}</span>
                        <ChevronRight className="ml-auto h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          {!verdict.enabled && verdict.reason && <p className="text-xs text-muted-foreground">{verdict.reason}</p>}
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!verdict.enabled || busy || loading}
            onClick={async () => {
              setBusy(true);
              try {
                await onMove(dir);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Moving…' : 'Move here'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default MoveDialog;
