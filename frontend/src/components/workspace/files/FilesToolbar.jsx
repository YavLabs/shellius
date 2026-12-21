import { ArrowUp, FolderPlus, FolderUp, Home, RefreshCw, Upload } from 'lucide-react';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

export function ToolButton({ label, onClick, disabled = false, disabledReason, children }) {
  const button = (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button gets no pointer events, so the tooltip hangs off a wrapper. */}
        <span className={cn('inline-flex', disabled && 'cursor-not-allowed')} tabIndex={disabled ? 0 : -1}>
          {button}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{disabled && disabledReason ? disabledReason : label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Home / up / refresh on the left, new folder / upload on the right. Upload
 * and new folder are disabled (with the reason as tooltip) unless the session
 * is in FULL mode.
 */
function FilesToolbar({ canModify, readOnlyReason, atRoot, refreshing, onHome, onUp, onRefresh, onNewFolder, onUpload, onUploadFolder }) {
  return (
    <div className="flex items-center gap-0.5">
      <ToolButton label="Home folder" onClick={onHome}>
        <Home className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label="Up one folder" onClick={onUp} disabled={atRoot} disabledReason="Already at /">
        <ArrowUp className="h-3.5 w-3.5" />
      </ToolButton>
      <ToolButton label="Refresh" onClick={onRefresh}>
        <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
      </ToolButton>
      <div className="ml-auto flex items-center gap-0.5">
        <ToolButton label="New folder" onClick={onNewFolder} disabled={!canModify} disabledReason={readOnlyReason}>
          <FolderPlus className="h-3.5 w-3.5" />
        </ToolButton>
        <ToolButton label="Upload files" onClick={onUpload} disabled={!canModify} disabledReason={readOnlyReason}>
          <Upload className="h-3.5 w-3.5" />
        </ToolButton>
        {onUploadFolder && (
          <ToolButton label="Upload folder" onClick={onUploadFolder} disabled={!canModify} disabledReason={readOnlyReason}>
            <FolderUp className="h-3.5 w-3.5" />
          </ToolButton>
        )}
      </div>
    </div>
  );
}

export default FilesToolbar;
