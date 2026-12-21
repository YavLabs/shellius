import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, Folder, Loader2, Pause, Play, RotateCcw, X } from 'lucide-react';
import UploadRow from '@/components/workspace/files/UploadRow';
import { formatBytes, formatEta, formatSpeed } from '@/lib/fileTransfer';
import { announcement, trayHeadline, trayRows, aggregate, RUNNING } from '@/lib/files/uploadTray';
import { cn } from '@/lib/utils';

function IconButton({ label, onClick, children, className }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
        className
      )}
    >
      {children}
    </button>
  );
}

function Progress({ pct, label }) {
  return (
    <progress
      value={pct}
      max={100}
      aria-label={label}
      className="block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
    />
  );
}

/** One uploaded folder: aggregate progress, and its files on demand. */
function FolderUploadRow({ row, uploads }) {
  const [open, setOpen] = useState(false);
  const { agg } = row;
  const ids = row.items.map((i) => i.id);
  const failed = row.items.filter((i) => i.state === 'error');
  const running = agg.state === 'uploading';
  const paused = agg.state === 'paused';
  const finished = agg.state === 'done' || agg.state === 'cancelled';
  const StatusIcon = agg.state === 'done' ? CheckCircle2 : agg.state === 'error' || agg.state === 'conflict' ? AlertCircle : running ? Loader2 : Folder;

  return (
    <li className="px-3 py-2" data-upload-state={agg.state} aria-label={`Upload folder ${row.name}`}>
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${open ? 'Hide' : 'Show'} files in ${row.name}`}
          onClick={() => setOpen((v) => !v)}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        </button>
        <StatusIcon
          aria-hidden="true"
          className={cn(
            'h-3.5 w-3.5 shrink-0',
            agg.state === 'done' && 'text-emerald-500',
            (agg.state === 'error' || agg.state === 'conflict') && 'text-destructive',
            running && 'animate-spin text-muted-foreground',
            !running && agg.state !== 'done' && agg.state !== 'error' && agg.state !== 'conflict' && 'text-sky-500'
          )}
        />
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={`${row.dir}/${row.name}`}>
          {row.name}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {running && (
            <IconButton label="Pause folder" onClick={() => row.items.filter((i) => i.state === 'uploading').forEach((i) => uploads.pause(i.id))}>
              <Pause className="h-3 w-3" />
            </IconButton>
          )}
          {paused && (
            <IconButton label="Resume folder" onClick={() => row.items.filter((i) => i.state === 'paused').forEach((i) => uploads.resume(i.id))}>
              <Play className="h-3 w-3" />
            </IconButton>
          )}
          {failed.length > 0 && !running && (
            <IconButton label={`Retry ${failed.length} failed`} onClick={() => failed.forEach((i) => uploads.retry(i.id))}>
              <RotateCcw className="h-3 w-3" />
            </IconButton>
          )}
          {finished || (!running && !paused) ? (
            <IconButton label="Dismiss" onClick={() => ids.forEach((id) => uploads.dismiss(id))}>
              <X className="h-3 w-3" />
            </IconButton>
          ) : (
            <IconButton
              label="Cancel folder upload"
              className="hover:bg-destructive/10 hover:text-destructive"
              onClick={() => row.items.filter((i) => i.state !== 'done' && i.state !== 'cancelled').forEach((i) => uploads.cancel(i.id))}
            >
              <X className="h-3 w-3" />
            </IconButton>
          )}
        </div>
      </div>
      <div className="pl-[52px]">
        {!finished && (
          <div className="mt-1.5">
            <Progress pct={agg.pct} label={`${row.name} upload progress`} />
          </div>
        )}
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-[11px] tabular-nums text-muted-foreground">
          <span>
            {agg.counts.done} of {agg.total - agg.counts.cancelled} files
          </span>
          <span aria-hidden="true">·</span>
          <span>
            {formatBytes(agg.bytesDone)} of {formatBytes(agg.totalBytes)}
          </span>
          {running && agg.speed > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span>{formatSpeed(agg.speed)}</span>
              {agg.eta != null && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{formatEta(agg.eta)}</span>
                </>
              )}
            </>
          )}
          {agg.counts.error > 0 && <span className="text-destructive">· {agg.counts.error} failed</span>}
          {agg.counts.conflict > 0 && <span className="text-destructive">· {agg.counts.conflict} need a decision</span>}
        </p>
      </div>
      {open && (
        <ul className="mt-1.5 max-h-48 overflow-y-auto rounded-md border border-border/60 bg-muted/20" aria-label={`Files in ${row.name}`}>
          {row.items.map((item) => (
            <UploadRow
              key={item.id}
              item={{ ...item, name: item.relPath || item.name }}
              onPause={() => uploads.pause(item.id)}
              onResume={() => uploads.resume(item.id)}
              onCancel={() => uploads.cancel(item.id)}
              onRetry={() => uploads.retry(item.id)}
              onOverwrite={() => uploads.overwrite(item.id)}
              onDismiss={() => uploads.skip(item.id)}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/**
 * UploadTray — bottom-right, collapsible, Drive-style. Shows every Files-page
 * upload across folders and servers (FilesUploadsContext): loose files as
 * rows, uploaded folders as one row with aggregate progress and an
 * expandable file list. Per-file pause / resume / cancel / retry. Finished
 * and failed uploads are announced through a polite live region.
 */
function UploadTray({ uploads, className }) {
  const [collapsed, setCollapsed] = useState(false);
  const [live, setLive] = useState('');
  const prev = useRef(uploads.items);

  useEffect(() => {
    const msg = announcement(prev.current, uploads.items);
    prev.current = uploads.items;
    if (msg) setLive(msg);
  }, [uploads.items]);

  if (uploads.items.length === 0) {
    return (
      <div className="sr-only" aria-live="polite">
        {live}
      </div>
    );
  }

  const rows = trayRows(uploads.items);
  const agg = aggregate(uploads.items);
  const running = uploads.items.some((i) => RUNNING.has(i.state) || i.state === 'queued');
  const headline = trayHeadline(rows);

  return (
    <section
      aria-label="Uploads"
      className={cn(
        'fixed bottom-4 right-4 z-40 flex w-[22rem] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-lg border border-border bg-card shadow-xl max-md:bottom-20',
        className
      )}
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border px-3">
        {running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : agg.state === 'done' ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
        ) : agg.state === 'error' || agg.state === 'conflict' ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
        ) : null}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{headline}</span>
        {running && agg.eta != null && <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">{formatEta(agg.eta)}</span>}
        <IconButton label={collapsed ? 'Expand uploads' : 'Collapse uploads'} onClick={() => setCollapsed((v) => !v)}>
          {collapsed ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </IconButton>
        {!running && (
          <IconButton label="Close and clear finished" onClick={() => uploads.items.forEach((i) => (i.state === 'paused' ? null : uploads.dismiss(i.id)))}>
            <X className="h-3.5 w-3.5" />
          </IconButton>
        )}
      </div>
      {running && (
        <div className="px-3 pt-0">
          <Progress pct={agg.pct} label="Total upload progress" />
        </div>
      )}
      {!collapsed && (
        <ul className="max-h-80 divide-y divide-border/60 overflow-y-auto">
          {rows.map((row) =>
            row.kind === 'folder' ? (
              <FolderUploadRow key={row.id} row={row} uploads={uploads} />
            ) : (
              <UploadRow
                key={row.id}
                item={row.item}
                onPause={() => uploads.pause(row.id)}
                onResume={() => uploads.resume(row.id)}
                onCancel={() => uploads.cancel(row.id)}
                onRetry={() => uploads.retry(row.id)}
                onOverwrite={() => uploads.overwrite(row.id)}
                onDismiss={() => uploads.dismiss(row.id)}
              />
            )
          )}
        </ul>
      )}
      <div className="sr-only" aria-live="polite">
        {live}
      </div>
    </section>
  );
}

export default UploadTray;
