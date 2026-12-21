import { ArrowDownToLine, ArrowUpFromLine, FileArchive, FolderPlus, Pencil, Trash2, FolderSync } from 'lucide-react';
import { formatBytes, transferActionLabel } from '@/lib/fileTransfer';
import { formatDateTime } from '@/utils/time';

const ICONS = {
  'session.file.download': ArrowDownToLine,
  'session.file.download_zip': FileArchive,
  'session.file.upload': ArrowUpFromLine,
  'session.file.mkdir': FolderPlus,
  'session.file.rename': Pencil,
  'session.file.delete': Trash2,
};

const normalise = (action) => (String(action || '').startsWith('session.file.') ? action : `session.file.${action}`);

/**
 * Files moved during a session, from `Session.metadata.fileTransfers`
 * (`{ at, action, path, size }`, capped at 500 by the backend). The same
 * events are markers in the recording, so the replay timeline shows them too.
 */
function SessionTransfers({ transfers }) {
  const list = Array.isArray(transfers) ? transfers : [];
  if (list.length === 0) return null;
  return (
    <div className="mt-4">
      <div className="mb-2 flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        <FolderSync className="h-3.5 w-3.5" />
        File transfers ({list.length})
        {list.length >= 500 && (
          <span className="ml-1 normal-case tracking-normal text-[11px] text-muted-foreground/70">latest 500; the audit log has all</span>
        )}
      </div>
      <ol className="max-h-64 overflow-y-auto rounded-md border border-border bg-muted/20 text-xs">
        {list.map((t, i) => {
          const action = normalise(t.action);
          const Icon = ICONS[action] || FolderSync;
          return (
            <li key={`${t.at}-${i}`} className="flex items-start gap-3 border-b border-border/60 px-3 py-1.5 last:border-0">
              <span className="shrink-0 select-none tabular-nums text-muted-foreground/70">{formatDateTime(t.at)}</span>
              <span className="flex shrink-0 items-center gap-1 text-foreground">
                <Icon className="h-3 w-3 text-muted-foreground" aria-hidden="true" />
                {transferActionLabel(action)}
              </span>
              <span className="min-w-0 flex-1 break-all font-mono text-foreground">{t.path}</span>
              {t.size != null && <span className="shrink-0 tabular-nums text-muted-foreground">{formatBytes(t.size)}</span>}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export default SessionTransfers;
