import { useState } from 'react';
import { Check, ClipboardCopy, X } from 'lucide-react';
import FileIcon from '@/components/files/FileIcon';
import { formatBytes, transferActionLabel } from '@/lib/fileTransfer';
import { entryKind, kindLabel, permissionString } from '@/lib/files/entries';
import { formatDateTime, relativeTime } from '@/utils/time';

function Row({ label, children }) {
  return (
    <div className="grid grid-cols-[5.5rem_1fr] gap-2 py-1.5 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-foreground">{children}</dd>
    </div>
  );
}

function CopyPath({ path }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-start gap-1">
      <code className="min-w-0 flex-1 break-all font-mono text-[11px] text-foreground">{path}</code>
      <button
        type="button"
        aria-label="Copy full path"
        title="Copy full path"
        onClick={() => {
          navigator.clipboard?.writeText(path).then(
            () => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            },
            () => {}
          );
        }}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <ClipboardCopy className="h-3.5 w-3.5" />}
      </button>
    </div>
  );
}

/**
 * Right-hand details: the selected item (name, type, size, modified,
 * permissions, full path with copy), or a summary of a multi-selection, or
 * the current folder; then this session's recent transfers (kept by the page
 * for the actions done here — the audited history is on the Sessions page).
 */
function DetailsPane({ entries, folder, transfers = [], onClose }) {
  const single = entries.length === 1 ? entries[0] : null;
  const subject = single || (entries.length === 0 ? folder : null);
  const totalBytes = entries.reduce((n, e) => n + (e.type === 'file' ? Number(e.size) || 0 : 0), 0);

  return (
    <aside aria-label="Details" className="flex w-72 shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-card max-lg:hidden">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">Details</span>
        <button
          type="button"
          aria-label="Close details"
          onClick={onClose}
          className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {subject ? (
          <>
            <div className="mb-3 flex items-center gap-2.5">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-muted">
                <FileIcon entry={subject} className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground" title={subject.name}>
                  {subject.name}
                </p>
                <p className="text-[11px] text-muted-foreground">
                  {single ? kindLabel(entryKind(subject)) : 'Current folder'}
                </p>
              </div>
            </div>
            <dl className="divide-y divide-border/60">
              {subject.type !== 'dir' && subject.size != null && <Row label="Size">{formatBytes(subject.size)}</Row>}
              {subject.mtime && (
                <Row label="Modified">
                  <span title={formatDateTime(subject.mtime)}>{relativeTime(subject.mtime)}</span>
                  <span className="block text-[11px] text-muted-foreground">{formatDateTime(subject.mtime)}</span>
                </Row>
              )}
              {subject.mode && (
                <Row label="Permissions">
                  <span className="font-mono">{subject.mode}</span>{' '}
                  <span className="font-mono text-muted-foreground">{permissionString(subject.mode, subject.type)}</span>
                </Row>
              )}
              {subject.linkTarget && (
                <Row label="Links to">
                  <span className="break-all font-mono text-[11px]">{subject.linkTarget}</span>
                </Row>
              )}
              <Row label="Path">
                <CopyPath path={subject.path} />
              </Row>
            </dl>
          </>
        ) : (
          <div className="text-sm">
            <p className="font-medium text-foreground">{entries.length} items selected</p>
            <p className="mt-1 text-xs text-muted-foreground">
              {entries.filter((e) => e.type === 'dir').length} folders, {entries.filter((e) => e.type !== 'dir').length} files
              {totalBytes > 0 ? ` · ${formatBytes(totalBytes)} in files` : ''}
            </p>
          </div>
        )}

        <h3 className="mb-1.5 mt-5 text-xs font-medium uppercase tracking-wide text-muted-foreground">Recent in this session</h3>
        {transfers.length === 0 ? (
          <p className="text-xs text-muted-foreground">No transfers yet.</p>
        ) : (
          <ul className="space-y-1.5">
            {transfers.slice(0, 20).map((t) => (
              <li key={t.id} className="text-xs">
                <span className="text-foreground">{t.label || transferActionLabel(t.action)}</span>{' '}
                <span className="break-all font-mono text-[11px] text-muted-foreground">{t.path}</span>
                <span className="block text-[11px] text-muted-foreground">
                  {relativeTime(t.at)}
                  {t.size ? ` · ${formatBytes(t.size)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
}

export default DetailsPane;
