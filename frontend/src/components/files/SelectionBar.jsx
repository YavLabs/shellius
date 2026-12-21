import { Download, FileArchive, FolderInput, Pencil, Trash2, X } from 'lucide-react';
import ActionButton from '@/components/files/ActionButton';
import { formatBytes } from '@/lib/fileTransfer';

/**
 * Replaces the toolbar while something is selected (Drive-style):
 * "3 selected · 1.2 GB" · Download / Download as zip / Move / Rename / Delete · Clear.
 * `actions` = { download, downloadZip, move, rename, delete } → { enabled, reason }.
 */
function SelectionBar({ entries, actions, onDownload, onDownloadZip, onMove, onRename, onDelete, onClear }) {
  const n = entries.length;
  const bytes = entries.reduce((sum, e) => sum + (e.type === 'file' ? Number(e.size) || 0 : 0), 0);
  const single = n === 1 && entries[0].type === 'file';
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="toolbar" aria-label={`${n} selected`}>
      <ActionButton icon={X} label="Clear selection (Esc)" iconOnly variant="ghost" onClick={onClear} />
      <span className="mr-1 text-xs font-medium text-foreground" aria-live="polite">
        {n} selected
        {bytes > 0 && <span className="font-normal text-muted-foreground"> · {formatBytes(bytes)}</span>}
      </span>
      <div className="ml-auto flex flex-wrap items-center gap-1.5">
        {single ? (
          <ActionButton icon={Download} label="Download" onClick={onDownload} disabled={!actions.download.enabled} reason={actions.download.reason} />
        ) : (
          <ActionButton
            icon={FileArchive}
            label="Download as zip"
            onClick={onDownloadZip}
            disabled={!actions.downloadZip.enabled}
            reason={actions.downloadZip.reason}
          />
        )}
        <ActionButton icon={FolderInput} label="Move to…" onClick={onMove} disabled={!actions.move.enabled} reason={actions.move.reason} />
        <ActionButton icon={Pencil} label="Rename" onClick={onRename} disabled={!actions.rename.enabled} reason={actions.rename.reason} />
        <ActionButton icon={Trash2} label="Delete" variant="danger" onClick={onDelete} disabled={!actions.delete.enabled} reason={actions.delete.reason} />
      </div>
    </div>
  );
}

export default SelectionBar;
