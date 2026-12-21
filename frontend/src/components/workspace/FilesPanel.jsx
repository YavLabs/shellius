import { useCallback, useEffect, useRef, useState } from 'react';
import { FolderOpen, FolderX, Loader2, Unplug, Upload, X } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import ConfirmDialog from '@/components/shared/ConfirmDialog';
import FilesToolbar, { ToolButton } from '@/components/workspace/files/FilesToolbar';
import PathBar from '@/components/workspace/files/PathBar';
import FileList from '@/components/workspace/files/FileList';
import UploadRow from '@/components/workspace/files/UploadRow';
import NameDialog from '@/components/workspace/files/NameDialog';
import useFileUploads from '@/hooks/useFileUploads';
import { nextGroupId } from '@/hooks/useFileUploads';
import { captureDrop, dropHasFolder, planUpload, treeFromCapturedDrop, treeFromFileList } from '@/lib/files/folderTree';
import {
  listFiles,
  makeDirectory,
  makeDirectories,
  renameFile,
  deleteFile,
  createDownloadTicket,
} from '@/services/fileTransferService';
import {
  canDownload as modeCanDownload,
  canModify as modeCanModify,
  fileErrorCode,
  fileErrorMessage,
  formatBytes,
  isSessionGoneError,
  joinPath,
  parentPath,
  startNativeDownload,
} from '@/lib/fileTransfer';
import { isRdpTab } from '@/lib/rdpPanes';
import { cn } from '@/lib/utils';

const ENDED_STATES = new Set(['ended', 'lost', 'error']);

function PanelMessage({ icon: Icon, title, spin = false, children }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center">
      <Icon className={cn('h-8 w-8 text-muted-foreground/40', spin && 'animate-spin')} aria-hidden="true" />
      <p className="text-sm font-medium text-foreground">{title}</p>
      {children && <div className="text-xs text-muted-foreground">{children}</div>}
    </div>
  );
}

function readOnlyReasonFor(hub) {
  return hub?.authMethod === 'quick_connect'
    ? 'Upload is not allowed for Quick Connect sessions'
    : 'Upload not granted on this access request';
}


/**
 * FilesPanel — right-hand panel in the Terminals workspace: browse, upload
 * and download files on the server of the ACTIVE tab, over that tab's own
 * SSH session (SFTP channel on the same connection; no new key or login).
 *
 * What it offers follows the session's `fileTransfer.mode` (contract §2):
 *   NONE      an explanation, nothing else
 *   DOWNLOAD  browse + download; upload/new folder disabled with the reason,
 *             rename/delete not offered
 *   FULL      everything
 * The API enforces the same rules; the panel only hides what would be refused.
 *
 * Stays mounted while hidden (`open=false`) so running uploads keep going
 * when the panel is closed or another tab is selected.
 */
function FilesPanel({ workspace, open = true, onClose }) {
  const { activeTab, liveSessions } = workspace;
  const terminalTab = activeTab && activeTab.kind !== 'request' && !isRdpTab(activeTab) ? activeTab : null;
  const sessionId = terminalTab?.sessionId || null;
  const hub = sessionId ? (liveSessions || []).find((s) => s.id === sessionId) : null;
  const ended = !!terminalTab && ENDED_STATES.has(terminalTab.state);

  // Keyed by session so a tab switch never shows (or acts on) the previous
  // session's folder, not even for one render.
  const [listingState, setListingState] = useState(null);
  const listing = listingState && listingState.sessionId === sessionId ? listingState.data : null;
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [serverDisabled, setServerDisabled] = useState(false);
  const [gone, setGone] = useState(false);
  const [notice, setNotice] = useState(null); // { tone: 'error'|'info', text }
  const [dragOver, setDragOver] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);

  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const reqRef = useRef(0);
  const lastPathRef = useRef(new Map()); // sessionId → last folder shown
  const currentRef = useRef({ sessionId: null, path: null });
  currentRef.current = { sessionId, path: listing?.path ?? null };

  const fileTransfer = listing?.fileTransfer ?? hub?.fileTransfer ?? null;
  const mode = serverDisabled ? 'NONE' : fileTransfer?.mode ?? null;
  const canDownload = modeCanDownload(mode);
  const canModify = modeCanModify(mode);
  const readOnlyReason = readOnlyReasonFor(hub);

  const load = useCallback(
    async (path, { quiet = false } = {}) => {
      if (!sessionId) return;
      const req = (reqRef.current += 1);
      if (!quiet) setLoading(true);
      setLoadError(null);
      try {
        const data = await listFiles(sessionId, path || undefined);
        if (req !== reqRef.current) return;
        setListingState({ sessionId, data });
        setServerDisabled(false);
        if (data?.path) lastPathRef.current.set(sessionId, data.path);
      } catch (err) {
        if (req !== reqRef.current) return;
        if (fileErrorCode(err) === 'FILE_TRANSFER_DISABLED') setServerDisabled(true);
        else if (isSessionGoneError(err)) setGone(true);
        else setLoadError(err);
      } finally {
        if (req === reqRef.current) setLoading(false);
      }
    },
    [sessionId]
  );

  const uploads = useFileUploads({
    onComplete: (item) => {
      const cur = currentRef.current;
      if (item.sessionId === cur.sessionId && item.dir === cur.path) load(cur.path, { quiet: true });
    },
  });
  const { stopSession } = uploads;

  // A different session (tab switch) starts from where it was last left.
  useEffect(() => {
    setLoadError(null);
    setServerDisabled(false);
    setGone(false);
    setNotice(null);
  }, [sessionId]);

  const hubSaysNone = hub?.fileTransfer?.mode === 'NONE';
  useEffect(() => {
    if (!open || !sessionId || ended || hubSaysNone) return;
    if (listing) return;
    load(lastPathRef.current.get(sessionId));
  }, [open, sessionId, ended, hubSaysNone, listing, load]);

  // The session ended (expiry, revoke, exit): its uploads cannot finish.
  useEffect(() => {
    if ((ended || gone) && sessionId) stopSession(sessionId);
  }, [ended, gone, sessionId, stopSession]);

  const handleActionError = (err, fallback) => {
    if (isSessionGoneError(err)) setGone(true);
    else if (fileErrorCode(err) === 'FILE_TRANSFER_DISABLED') setServerDisabled(true);
    else setNotice({ tone: 'error', text: fileErrorMessage(err, fallback) });
  };

  const queueFiles = (files) => {
    if (!listing?.path || files.length === 0) return;
    const max = fileTransfer?.maxBytes;
    const ok = [];
    const tooBig = [];
    for (const f of files) (max && f.size > max ? tooBig : ok).push(f);
    if (tooBig.length) {
      setNotice({
        tone: 'error',
        text: `${tooBig.map((f) => f.name).join(', ')}: larger than the ${formatBytes(max)} limit.`,
      });
    }
    uploads.add(sessionId, listing.path, ok);
  };

  /**
   * Folder upload (picker or drop): create the folders (mkdir -p), then queue
   * the files with their relative paths; each top-level folder is one group.
   * Existing folders are merged; an existing file asks Replace/Skip on its row.
   */
  const queueTree = async (tree) => {
    if (!listing?.path) return;
    const dir = listing.path;
    const plan = planUpload(dir, tree);
    const max = fileTransfer?.maxBytes;
    const tooBig = plan.uploads.filter((u) => max && u.file.size > max);
    const ok = plan.uploads.filter((u) => !(max && u.file.size > max));
    if (tooBig.length) {
      setNotice({ tone: 'error', text: `${tooBig.map((u) => u.name).join(', ')}: larger than the ${formatBytes(max)} limit.` });
    }
    try {
      if (plan.mkdirs.length) await makeDirectories(sessionId, plan.mkdirs, { parents: true });
    } catch (err) {
      handleActionError(err, 'Could not create the folders.');
      return;
    }
    const byRoot = new Map();
    for (const u of ok) {
      const key = u.relPath.includes('/') ? u.root : null;
      if (!byRoot.has(key)) byRoot.set(key, []);
      byRoot.get(key).push(u);
    }
    for (const [root, list] of byRoot) {
      uploads.addMany(sessionId, list, root ? { groupId: nextGroupId(), groupName: root, groupDir: dir } : null);
    }
    if (plan.mkdirs.length) load(dir, { quiet: true });
  };

  const download = async (entry, kind = 'file') => {
    setNotice(null);
    try {
      const ticket = await createDownloadTicket(sessionId, { path: entry.path, kind });
      startNativeDownload(ticket.url, kind === 'zip' ? `${entry.name}.zip` : entry.name);
      setNotice({
        tone: 'info',
        text:
          kind === 'zip'
            ? `Downloading ${entry.name}.zip. Zip downloads cannot be paused or resumed.`
            : `Downloading ${entry.name}. Your browser shows its progress.`,
      });
    } catch (err) {
      handleActionError(err, 'Download failed.');
    }
  };

  const confirmDelete = async () => {
    const target = deleteTarget;
    setDeleteTarget(null);
    if (!target) return;
    try {
      await deleteFile(sessionId, target.path);
      load(listing?.path, { quiet: true });
    } catch (err) {
      handleActionError(err, 'Delete failed.');
    }
  };

  const onDragOver = (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = canModify ? 'copy' : 'none';
    if (!dragOver) setDragOver(true);
  };
  const onDragLeave = (e) => {
    if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(false);
  };
  const onDrop = (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
    e.preventDefault();
    setDragOver(false);
    if (!canModify) {
      setNotice({ tone: 'error', text: `${readOnlyReason}.` });
      return;
    }
    const captured = captureDrop(e.dataTransfer); // synchronous: items die with the event
    if (!dropHasFolder(captured)) {
      if (captured.entries.length) treeFromCapturedDrop(captured).then((tree) => queueFiles(tree.files.map((f) => f.file)));
      else queueFiles(captured.files);
      return;
    }
    treeFromCapturedDrop(captured)
      .then(queueTree)
      .catch((err) => setNotice({ tone: 'error', text: err.message || 'Could not read the dropped folder.' }));
  };

  const target = hub?.username || terminalTab?.username;
  const host = hub?.host || terminalTab?.host;
  const sessionUploads = uploads.items.filter((it) => it.sessionId === sessionId);
  const finishedCount = sessionUploads.filter((it) => it.state === 'done' || it.state === 'cancelled').length;

  let body;
  if (!terminalTab) {
    body = (
      <PanelMessage icon={FolderOpen} title="No SSH session selected">
        {activeTab && isRdpTab(activeTab)
          ? 'File transfer works for SSH sessions only.'
          : 'Select an SSH terminal tab to browse its files.'}
      </PanelMessage>
    );
  } else if (ended || gone) {
    body = (
      <PanelMessage icon={Unplug} title="Session ended">
        Files are no longer available for this tab. Reconnect to browse them again.
      </PanelMessage>
    );
  } else if (!sessionId) {
    body = (
      <PanelMessage icon={Loader2} spin title="Connecting…">
        Files appear once the terminal is connected.
      </PanelMessage>
    );
  } else if (mode === 'NONE') {
    body = (
      <PanelMessage icon={FolderX} title="File transfer is not enabled">
        <p>
          The access policy for this server does not allow file transfer, or an administrator turned it off. Ask an
          administrator if you need it.
        </p>
      </PanelMessage>
    );
  } else if (loadError && !listing) {
    body = (
      <PanelMessage icon={FolderX} title="Could not open this folder">
        <p>{fileErrorMessage(loadError, 'Failed to list files.')}</p>
        <button type="button" onClick={() => load(lastPathRef.current.get(sessionId))} className="mt-2 font-medium text-primary hover:underline">
          Try again
        </button>
      </PanelMessage>
    );
  } else if (!listing) {
    body = <PanelMessage icon={Loader2} spin title="Loading files…" />;
  } else {
    body = (
      <>
        <div className="shrink-0 space-y-1 border-b border-border px-2 py-1.5">
          <FilesToolbar
            canModify={canModify}
            readOnlyReason={readOnlyReason}
            atRoot={listing.path === '/'}
            refreshing={loading}
            onHome={() => load(listing.home)}
            onUp={() => load(listing.parent || parentPath(listing.path))}
            onRefresh={() => load(listing.path)}
            onNewFolder={() => setNewFolderOpen(true)}
            onUpload={() => fileInputRef.current?.click()}
            onUploadFolder={() => folderInputRef.current?.click()}
          />
          <PathBar path={listing.path} onNavigate={(p) => load(p)} />
          {mode === 'DOWNLOAD' && (
            <p className="px-1 text-[11px] text-muted-foreground">Download only · {readOnlyReason}.</p>
          )}
        </div>

        {(notice || loadError) && (
          <div
            role={notice?.tone === 'error' || loadError ? 'alert' : 'status'}
            className={cn(
              'flex shrink-0 items-start gap-2 border-b border-border px-3 py-2 text-[11px]',
              notice?.tone === 'info' && !loadError ? 'text-muted-foreground' : 'bg-destructive/5 text-destructive'
            )}
          >
            <span className="min-w-0 flex-1">{loadError ? fileErrorMessage(loadError) : notice.text}</span>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => {
                setNotice(null);
                setLoadError(null);
              }}
              className="shrink-0 hover:text-foreground"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        <div className="relative min-h-0 flex-1 overflow-y-auto">
          <FileList
            entries={listing.entries}
            canDownload={canDownload}
            canModify={canModify}
            onOpen={(entry) => load(entry.path)}
            onDownload={(entry) => download(entry, 'file')}
            onDownloadZip={(entry) => download(entry, 'zip')}
            onRename={setRenameTarget}
            onDelete={setDeleteTarget}
          />
        </div>

        {sessionUploads.length > 0 && (
          <section className="max-h-56 shrink-0 overflow-y-auto border-t border-border" aria-label="Uploads">
            <div className="flex items-center justify-between px-3 py-1.5">
              <span className="text-[11px] font-medium text-muted-foreground">Uploads</span>
              {finishedCount > 0 && (
                <button type="button" onClick={uploads.clearFinished} className="text-[11px] font-medium text-primary hover:underline">
                  Clear finished
                </button>
              )}
            </div>
            <ul className="divide-y divide-border/60">
              {sessionUploads.map((item) => (
                <UploadRow
                  key={item.id}
                  item={item}
                  onPause={() => uploads.pause(item.id)}
                  onResume={() => uploads.resume(item.id)}
                  onCancel={() => uploads.cancel(item.id)}
                  onRetry={() => uploads.retry(item.id)}
                  onOverwrite={() => uploads.overwrite(item.id)}
                  onDismiss={() => uploads.dismiss(item.id)}
                />
              ))}
            </ul>
          </section>
        )}

        {dragOver && (
          <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-lg border-2 border-dashed border-primary bg-card/90 text-center">
            <Upload className="h-6 w-6 text-primary" aria-hidden="true" />
            <p className="text-sm font-medium text-foreground">
              {canModify ? `Drop to upload to ${listing.path}` : readOnlyReason}
            </p>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          data-testid="files-upload-input"
          onChange={(e) => {
            queueFiles(Array.from(e.target.files || []));
            e.target.value = '';
          }}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          hidden
          webkitdirectory=""
          data-testid="files-upload-folder-input"
          onChange={(e) => {
            const tree = treeFromFileList(e.target.files);
            e.target.value = '';
            queueTree(tree);
          }}
        />
      </>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      <aside
        aria-label="Files"
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        className={cn(
          'relative flex h-full w-96 shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-card',
          !open && 'hidden'
        )}
      >
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
            Files
            {terminalTab && host && (
              <span className="font-normal text-muted-foreground">
                {' '}
                on <span className="font-mono text-xs">{target ? `${target}@${host}` : host}</span>
              </span>
            )}
          </span>
          <ToolButton label="Close panel" onClick={onClose}>
            <X className="h-3.5 w-3.5" />
          </ToolButton>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">{body}</div>
      </aside>

      <NameDialog
        open={newFolderOpen}
        title="New folder"
        label={`Folder name in ${listing?.path || ''}`}
        submitLabel="Create"
        errorMessage={(err) => fileErrorMessage(err, 'Could not create the folder.')}
        onClose={() => setNewFolderOpen(false)}
        onSubmit={async (name) => {
          await makeDirectory(sessionId, joinPath(listing.path, name));
          setNewFolderOpen(false);
          load(listing.path, { quiet: true });
        }}
      />
      <NameDialog
        open={!!renameTarget}
        title={`Rename ${renameTarget?.name || ''}`}
        label="New name"
        initialValue={renameTarget?.name || ''}
        submitLabel="Rename"
        errorMessage={(err) => fileErrorMessage(err, 'Rename failed.')}
        onClose={() => setRenameTarget(null)}
        onSubmit={async (name) => {
          if (name !== renameTarget.name) {
            await renameFile(sessionId, { from: renameTarget.path, to: joinPath(parentPath(renameTarget.path), name) });
          }
          setRenameTarget(null);
          load(listing.path, { quiet: true });
        }}
      />
      <ConfirmDialog
        open={!!deleteTarget}
        title={`Delete ${deleteTarget?.type === 'dir' ? 'folder' : 'file'}`}
        message={`Delete ${deleteTarget?.path || ''} on the server? This cannot be undone.${
          deleteTarget?.type === 'dir' ? ' Only empty folders can be deleted.' : ''
        }`}
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </TooltipProvider>
  );
}

export default FilesPanel;
