import { AlertCircle, CheckCircle2, Loader2, Pause, Play, RotateCcw, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fileErrorMessage, formatBytes, formatEta, formatSpeed } from '@/lib/fileTransfer';

function RowButton({ label, onClick, children, className }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground',
        className
      )}
    >
      {children}
    </button>
  );
}

const STATUS_TEXT = {
  queued: 'Waiting…',
  starting: 'Starting…',
  completing: 'Finishing…',
  paused: 'Paused',
  cancelled: 'Cancelled',
};

/**
 * One upload in the Files panel: name, a progress bar, speed and time left,
 * and pause / resume / cancel. A 409 ALREADY_EXISTS turns the row into a
 * "Replace?" prompt instead of an error.
 */
function UploadRow({ item, onPause, onResume, onCancel, onRetry, onOverwrite, onDismiss }) {
  const { state, progress, size, name } = item;
  const done = progress?.bytesDone ?? (state === 'done' ? size : 0);
  const pct = size > 0 ? Math.min(100, Math.round((done / size) * 100)) : state === 'done' ? 100 : 0;
  const running = state === 'uploading' || state === 'starting' || state === 'completing';

  return (
    <li className="px-3 py-2" data-upload-state={state} aria-label={`Upload ${name}`}>
      <div className="flex items-center gap-2">
        {state === 'done' ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" aria-hidden="true" />
        ) : state === 'error' || state === 'conflict' ? (
          <AlertCircle className="h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />
        ) : running ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
        ) : (
          <span className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground" title={item.path}>
          {name}
        </span>
        <div className="flex shrink-0 items-center gap-0.5">
          {state === 'uploading' && (
            <RowButton label="Pause" onClick={onPause}>
              <Pause className="h-3 w-3" />
            </RowButton>
          )}
          {state === 'paused' && (
            <RowButton label="Resume" onClick={onResume}>
              <Play className="h-3 w-3" />
            </RowButton>
          )}
          {state === 'error' && (
            <RowButton label="Retry" onClick={onRetry}>
              <RotateCcw className="h-3 w-3" />
            </RowButton>
          )}
          {state === 'done' || state === 'cancelled' || state === 'error' || state === 'conflict' ? (
            <RowButton label="Dismiss" onClick={onDismiss}>
              <X className="h-3 w-3" />
            </RowButton>
          ) : (
            <RowButton label="Cancel upload" onClick={onCancel} className="hover:bg-destructive/10 hover:text-destructive">
              <X className="h-3 w-3" />
            </RowButton>
          )}
        </div>
      </div>

      {state === 'conflict' ? (
        <div className="mt-1.5 flex items-center gap-2 pl-[22px] text-[11px]">
          <span className="min-w-0 flex-1 text-muted-foreground">A file with this name already exists. Replace it?</span>
          <button type="button" onClick={onOverwrite} className="font-medium text-primary hover:underline">
            Replace
          </button>
          <button type="button" onClick={onDismiss} className="font-medium text-muted-foreground hover:underline">
            Skip
          </button>
        </div>
      ) : state === 'error' ? (
        <p className="mt-1 pl-[22px] text-[11px] text-destructive">{fileErrorMessage(item.error, 'Upload failed.')}</p>
      ) : state === 'done' ? (
        <p className="mt-0.5 pl-[22px] text-[11px] text-muted-foreground">Uploaded · {formatBytes(size)}</p>
      ) : (
        <>
          <progress
            value={pct}
            max={100}
            aria-label={`${name} upload progress`}
            className="mt-1.5 block h-1 w-full appearance-none overflow-hidden rounded-full bg-muted [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
          />
          <p className="mt-1 flex items-center gap-1.5 text-[11px] tabular-nums text-muted-foreground">
            <span>
              {formatBytes(done)} of {formatBytes(size)}
            </span>
            {state === 'uploading' && progress?.speed > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>{formatSpeed(progress.speed)}</span>
                {progress.eta != null && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{formatEta(progress.eta)}</span>
                  </>
                )}
              </>
            )}
            {STATUS_TEXT[state] && state !== 'uploading' && (
              <>
                <span aria-hidden="true">·</span>
                <span>{STATUS_TEXT[state]}</span>
              </>
            )}
          </p>
        </>
      )}
    </li>
  );
}

export default UploadRow;
