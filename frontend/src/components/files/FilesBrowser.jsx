import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, FolderX, Loader2, LockKeyhole, SearchX, ServerOff, SquareTerminal, Upload, X } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '@/components/ui/context-menu';
import ConfirmDialog from '@/components/shared/ConfirmDialog';
import NameDialog from '@/components/workspace/files/NameDialog';
import FilesBreadcrumb from '@/components/files/FilesBreadcrumb';
import AccessBadge from '@/components/files/AccessBadge';
import FilesPageToolbar from '@/components/files/FilesPageToolbar';
import SelectionBar from '@/components/files/SelectionBar';
import FileListView from '@/components/files/FileListView';
import FileGridView from '@/components/files/FileGridView';
import DetailsPane from '@/components/files/DetailsPane';
import DropOverlay from '@/components/files/DropOverlay';
import MoveDialog from '@/components/files/MoveDialog';
import StateMessage from '@/components/files/StateMessage';
import ActionButton from '@/components/files/ActionButton';
import { ItemMenuButton, MenuGroups } from '@/components/files/FileMenus';
import useFilesDnd from '@/hooks/useFilesDnd';
import {
  createDownloadTicket,
  createZipTicket,
  deleteFiles,
  makeDirectories,
  makeDirectory,
  moveFiles,
  renameFile,
  listFiles,
} from '@/services/fileTransferService';
import {
  baseName,
  fileErrorCode,
  formatBytes,
  joinPath,
  parentPath,
  resolveDownloadUrl,
  startNativeDownload,
} from '@/lib/fileTransfer';
import { DEFAULT_SORT, visibleEntries } from '@/lib/files/entries';
import { filesErrorMessage } from '@/lib/files/errors';
import { actionState, contextMenuModel } from '@/lib/files/actions';
import {
  allSelected,
  clearSelection,
  clickSelect,
  moveFocus,
  orderedSelection,
  selectAll,
  someSelected,
  toggleAll,
  toggleSelect,
} from '@/lib/files/selection';
import { captureDrop, treeFromCapturedDrop, treeFromFileList } from '@/lib/files/folderTree';
import { prepareUpload } from '@/lib/files/uploadFlow';
import { supportsDownloadUrl, isTouchOnly } from '@/lib/files/dnd';
import { nextGroupId } from '@/hooks/useFileUploads';

const TICKET_TTL_MS = 9 * 60 * 1000;

const isTyping = (el) =>
  !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);

/** Columns of the grid, from the rendered cards' positions (for Up/Down keys). */
function gridColumns(el) {
  const cards = el ? Array.from(el.querySelectorAll('[role="option"]')) : [];
  if (cards.length < 2) return 1;
  const top = cards[0].offsetTop;
  const n = cards.findIndex((c) => c.offsetTop !== top);
  return n === -1 ? cards.length : Math.max(1, n);
}

const messageFor = (err, fallback) => filesErrorMessage(err, fallback);

/** Error codes that mean "this server can't do SFTP" (backend wording may vary). */
const SFTP_UNAVAILABLE = new Set(['SFTP_UNAVAILABLE']);

/**
 * FilesBrowser — one open Files session: header (breadcrumb, access badge,
 * Open in terminal), toolbar or selection bar, list/grid with the selection
 * model, right-click menu, drag and drop, details pane and dialogs.
 * Files.jsx keeps one browser state per session (lib/files/browserState.js)
 * and renders this for the active one.
 */
function FilesBrowser({
  session,
  label,
  browser,
  load,
  select,
  setFilter,
  view,
  onView,
  sort,
  onSort,
  detailsOpen,
  onToggleDetails,
  uploads,
  ask,
  onSessionGone,
  onOpenInTerminal,
  onToast,
  onAnnounce,
  transfers,
  recordTransfer,
}) {
  const sessionId = session.id;
  const { listing, loading, error, selection, filter } = browser;
  const path = listing?.path ?? null;
  const fileTransfer = listing?.fileTransfer ?? session.fileTransfer ?? null;
  const mode = fileTransfer?.mode ?? null;
  const authMethod = session.authMethod;
  const touch = useMemo(() => isTouchOnly(), []);

  const scrollRef = useRef(null);
  const gridRef = useRef(null);
  const filterRef = useRef(null);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);
  const itemRefs = useRef(new Map());
  const ticketCache = useRef(new Map());
  const focusByKeyboard = useRef(false);
  const checkboxShift = useRef(false);

  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState(null);
  const [deleteTargets, setDeleteTargets] = useState(null);
  const [moveTargets, setMoveTargets] = useState(null);
  const [menuScope, setMenuScope] = useState('background');
  const [draggingPaths, setDraggingPaths] = useState(null);

  const entries = useMemo(() => visibleEntries(listing?.entries, { query: filter, sort }), [listing, filter, sort]);
  const order = useMemo(() => entries.map((e) => e.path), [entries]);
  const byPath = useMemo(() => new Map((listing?.entries || []).map((e) => [e.path, e])), [listing]);
  const selected = useMemo(
    () => orderedSelection(selection, order).map((p) => byPath.get(p)).filter(Boolean),
    [selection, order, byPath]
  );
  const ctx = { mode, entries: selected, authMethod };
  const st = (action, entriesOverride) => actionState(action, entriesOverride ? { ...ctx, entries: entriesOverride } : ctx);

  // ── Errors ───────────────────────────────────────────────────────────────
  const handleError = useCallback(
    (err, fallback) => {
      const code = fileErrorCode(err);
      if (code === 'SESSION_NOT_FOUND' || code === 'SESSION_FORBIDDEN' || code === 'SESSION_ENDED') {
        onSessionGone(err);
        return;
      }
      onToast({ tone: 'error', text: messageFor(err, fallback) });
    },
    [onSessionGone, onToast]
  );

  // Report an ended session once per error object (the callback's identity
  // changes with every parent render).
  const reportedError = useRef(null);
  useEffect(() => {
    const code = fileErrorCode(error);
    if (error && reportedError.current !== error && (code === 'SESSION_NOT_FOUND' || code === 'SESSION_FORBIDDEN' || code === 'SESSION_ENDED')) {
      reportedError.current = error;
      onSessionGone(error);
    }
  }, [error, onSessionGone]);

  const refresh = useCallback(() => load(path, { quiet: true }), [load, path]);

  // ── Downloads ────────────────────────────────────────────────────────────
  const downloadFile = async (entry) => {
    try {
      const t = await createDownloadTicket(sessionId, { path: entry.path, kind: 'file' });
      startNativeDownload(t.url, entry.name);
      recordTransfer({ action: 'session.file.download', path: entry.path, size: entry.size });
      onToast({ text: `Downloading ${entry.name}. Your browser shows its progress.` });
    } catch (err) {
      handleError(err, 'Download failed.');
    }
  };

  const downloadZip = async (items) => {
    try {
      let t;
      let name;
      if (items.length === 1) {
        t = await createDownloadTicket(sessionId, { path: items[0].path, kind: 'zip' });
        name = `${items[0].name}.zip`;
      } else {
        t = await createZipTicket(sessionId, items.map((e) => e.path));
        name = `${baseName(path)}-${items.length}-items.zip`;
      }
      if (t.filename) name = t.filename; // the backend names the zip
      startNativeDownload(t.url, name);
      recordTransfer({ action: 'session.file.download_zip', path: items.length === 1 ? items[0].path : `${items.length} items in ${path}` });
      onToast({ text: `Downloading ${name}. Zip downloads cannot be paused or resumed.` });
    } catch (err) {
      handleError(err, 'Download failed.');
    }
  };

  /** Chromium drag-out: needs a ticket synchronously at dragstart, so prefetch on press. */
  const prefetchTicket = (entry) => {
    if (entry.type !== 'file' || !supportsDownloadUrl() || !actionState('download', { mode, entries: [entry] }).enabled) return;
    const hit = ticketCache.current.get(entry.path);
    if (hit && hit.exp > Date.now()) return;
    ticketCache.current.set(entry.path, { url: null, exp: Date.now() + TICKET_TTL_MS });
    createDownloadTicket(sessionId, { path: entry.path, kind: 'file' })
      .then((t) => {
        const rel = resolveDownloadUrl(t.url);
        const url = /^https?:/i.test(rel) ? rel : new URL(rel, window.location.origin).href;
        ticketCache.current.set(entry.path, { url, exp: Date.now() + TICKET_TTL_MS });
      })
      .catch(() => ticketCache.current.delete(entry.path));
  };
  const getDownloadUrl = (p) => {
    const hit = ticketCache.current.get(p);
    return hit && hit.url && hit.exp > Date.now() ? hit.url : null;
  };

  // ── Uploads ──────────────────────────────────────────────────────────────
  const runUpload = async (destDir, tree) => {
    if (!actionState('upload', { mode, authMethod }).enabled) {
      onToast({ tone: 'error', text: actionState('upload', { mode, authMethod }).reason });
      return;
    }
    if (!tree.files.length && !tree.dirs.length) return;
    try {
      let existing = listing?.entries || [];
      if (destDir !== path) existing = (await listFiles(sessionId, destDir)).entries || [];
      const prep = await prepareUpload({ destDir, tree, existing, ask, maxBytes: fileTransfer?.maxBytes });
      if (prep.tooBig.length) {
        onToast({
          tone: 'error',
          text: `${prep.tooBig.length === 1 ? prep.tooBig[0].name : `${prep.tooBig.length} files`}: larger than the ${formatBytes(fileTransfer?.maxBytes)} limit.`,
        });
      }
      if (prep.mkdirs.length) await makeDirectories(sessionId, prep.mkdirs, { parents: true });
      const hostLabel = label;
      for (const g of prep.groups) {
        uploads.addMany(
          sessionId,
          g.uploads.map((u) => ({ ...u, hostLabel })),
          { groupId: nextGroupId(), groupName: g.name, groupDir: destDir }
        );
      }
      if (prep.loose.length) uploads.addMany(sessionId, prep.loose.map((u) => ({ ...u, hostLabel })));
      if (prep.mkdirs.length && destDir === path) refresh();
      if (tree.skipped) onToast({ tone: 'error', text: `${tree.skipped} item(s) could not be read and were skipped.` });
    } catch (err) {
      handleError(err, 'Upload failed.');
    }
  };

  const uploadDropped = (destDir, dataTransfer) => {
    const captured = captureDrop(dataTransfer); // synchronous: items die with the event
    treeFromCapturedDrop(captured)
      .then((tree) => runUpload(destDir, tree))
      .catch((err) => onToast({ tone: 'error', text: err.message || 'Could not read the dropped items.' }));
  };

  // ── Changes ──────────────────────────────────────────────────────────────
  const doMove = async (paths, to, { undoable = true } = {}) => {
    try {
      const res = await moveFiles(sessionId, { paths, to });
      const failedPaths = new Set(res.failed.map((f) => f.path));
      const movedFrom = paths.filter((p) => !failedPaths.has(p));
      refresh();
      if (movedFrom.length) {
        movedFrom.forEach((p) => recordTransfer({ action: 'session.file.rename', label: 'Moved', path: `${p} → ${to}` }));
        const dest = to === '/' ? '/' : baseName(to);
        const what = movedFrom.length === 1 ? baseName(movedFrom[0]) : `${movedFrom.length} items`;
        const origin = parentPath(movedFrom[0]);
        const sameOrigin = movedFrom.every((p) => parentPath(p) === origin);
        onToast({
          text: `Moved ${what} to ${dest}${res.failed.length ? ` · ${res.failed.length} not moved` : ''}`,
          action:
            undoable && sameOrigin
              ? { label: 'Undo', onClick: () => doMove(movedFrom.map((p) => joinPath(to, baseName(p))), origin, { undoable: false }) }
              : null,
        });
        onAnnounce(`Moved ${what} to ${dest}.`);
      }
      if (res.failed.length && !movedFrom.length) {
        onToast({ tone: 'error', text: `${res.failed.length === 1 ? baseName(res.failed[0].path) : `${res.failed.length} items`} not moved: ${messageFor({ code: res.failed[0].code, message: res.failed[0].message })}` });
      }
      return true;
    } catch (err) {
      handleError(err, 'Move failed.');
      return false;
    }
  };

  const doDelete = async (items) => {
    setDeleteTargets(null);
    try {
      const res = await deleteFiles(sessionId, { paths: items.map((e) => e.path), recursive: items.some((e) => e.type === 'dir') });
      refresh();
      const n = items.length - res.failed.length;
      items.filter((e) => !res.failed.some((f) => f.path === e.path)).forEach((e) => recordTransfer({ action: 'session.file.delete', path: e.path }));
      if (res.failed.length) {
        onToast({ tone: 'error', text: `${res.failed.length} not deleted: ${messageFor({ code: res.failed[0].code, message: res.failed[0].message })}` });
      } else {
        onToast({ text: n === 1 ? `Deleted ${items[0].name}` : `Deleted ${n} items` });
      }
    } catch (err) {
      handleError(err, 'Delete failed.');
    }
  };

  const openEntry = (entry) => {
    if (entry.type === 'dir') load(entry.path);
    else if (entry.type === 'file' && st('download', [entry]).enabled) downloadFile(entry);
  };

  const copyPath = (entry) => {
    navigator.clipboard?.writeText(entry.path).then(
      () => onToast({ text: 'Path copied.' }),
      () => onToast({ tone: 'error', text: 'Could not copy to the clipboard.' })
    );
  };

  const runAction = (id, items = selected) => {
    const state = actionState(id, { ...ctx, entries: items });
    if (!state.enabled) {
      if (state.reason) onAnnounce(state.reason);
      return;
    }
    switch (id) {
      case 'open':
        openEntry(items[0]);
        break;
      case 'download':
        downloadFile(items[0]);
        break;
      case 'downloadZip':
        downloadZip(items);
        break;
      case 'move':
        setMoveTargets(items.map((e) => e.path));
        break;
      case 'rename':
        setRenameTarget(items[0]);
        break;
      case 'delete':
        setDeleteTargets(items);
        break;
      case 'copyPath':
        copyPath(items[0]);
        break;
      case 'details':
        if (!detailsOpen) onToggleDetails();
        break;
      case 'newFolder':
        setNewFolderOpen(true);
        break;
      case 'upload':
        fileInputRef.current?.click();
        break;
      case 'uploadFolder':
        folderInputRef.current?.click();
        break;
      case 'refresh':
        refresh();
        break;
      default:
    }
  };

  // ── Drag and drop ────────────────────────────────────────────────────────
  const dnd = useFilesDnd({
    sessionId,
    currentDir: path,
    mode,
    authMethod,
    scrollRef,
    disabled: !listing,
    onUploadDrop: uploadDropped,
    onMoveDrop: (paths, dir) => doMove(paths, dir),
    onSpringOpen: (dir) => load(dir),
    onAnnounce,
    getDownloadUrl,
    onDragFinished: () => setDraggingPaths(null),
  });
  const dropStateFor = (dir) => (dnd.state.active && dnd.state.dir === dir ? (dnd.state.enabled ? 'ok' : 'no') : null);

  // ── Selection + keyboard ─────────────────────────────────────────────────
  const focusPath = (p) => {
    const el = itemRefs.current.get(p);
    if (el) {
      el.focus({ preventScroll: false });
      el.scrollIntoView?.({ block: 'nearest' });
    }
  };
  useEffect(() => {
    if (focusByKeyboard.current && selection.focus) {
      focusByKeyboard.current = false;
      focusPath(selection.focus);
    }
  }, [selection.focus]);

  // Keyboard shortcuts listen on the <section>. After a dialog action the
  // row that had focus is often gone (renamed, moved, deleted) and focus
  // falls back to <body>, which silently disables Backspace/F2/Delete until
  // the user clicks the list again. Put focus back once the new listing is
  // on screen: on the item the action produced if there is one, otherwise on
  // the browser itself.
  const rootRef = useRef(null);
  const pendingFocus = useRef(undefined);
  const restoreFocusAfterLoad = (p = null) => {
    pendingFocus.current = p;
  };
  const refocusIfLost = () => {
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (!active || active === document.body) rootRef.current?.focus({ preventScroll: true });
    });
  };
  useEffect(() => {
    if (pendingFocus.current === undefined) return;
    const p = pendingFocus.current;
    pendingFocus.current = undefined;
    const el = p ? itemRefs.current.get(p) : null;
    if (el) {
      select((st) => clickSelect(clearSelection(st), p));
      el.focus({ preventScroll: false });
    } else {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [listing]);

  const onKeyDown = (e) => {
    if (isTyping(e.target) || !listing) return;
    const mod = e.metaKey || e.ctrlKey;
    const cols = view === 'grid' ? gridColumns(gridRef.current) : 1;
    const move = (opts) => {
      e.preventDefault();
      focusByKeyboard.current = true;
      select((s) => moveFocus(s, order, opts));
    };
    switch (e.key) {
      case 'ArrowDown':
        return move({ step: cols, extend: e.shiftKey });
      case 'ArrowUp':
        return move({ step: -cols, extend: e.shiftKey });
      case 'ArrowRight':
        return view === 'grid' ? move({ step: 1, extend: e.shiftKey }) : undefined;
      case 'ArrowLeft':
        return view === 'grid' ? move({ step: -1, extend: e.shiftKey }) : undefined;
      case 'Home':
        return move({ to: 'first', extend: e.shiftKey });
      case 'End':
        return move({ to: 'last', extend: e.shiftKey });
      case ' ':
        if (selection.focus) {
          e.preventDefault();
          select((s) => toggleSelect(s, s.focus, { order }));
        }
        return undefined;
      case 'Enter': {
        const target = selected.length === 1 ? selected[0] : byPath.get(selection.focus);
        if (target) {
          e.preventDefault();
          openEntry(target);
        }
        return undefined;
      }
      case 'Backspace':
        if (path && path !== '/') {
          e.preventDefault();
          load(listing.parent || parentPath(path));
        }
        return undefined;
      case 'Delete':
        if (selected.length) {
          e.preventDefault();
          runAction('delete');
        }
        return undefined;
      case 'F2':
        if (selected.length === 1) {
          e.preventDefault();
          runAction('rename');
        }
        return undefined;
      case 'Escape':
        if (selection.selected.length) {
          e.preventDefault();
          select((s) => clearSelection(s));
        }
        return undefined;
      case 'a':
      case 'A':
        if (mod) {
          e.preventDefault();
          select((s) => selectAll(s, order));
        }
        return undefined;
      default:
        return undefined;
    }
  };

  // Item contract shared by list and grid (see FileListView).
  const item = {
    props: (entry) => {
      const isSel = selection.selected.includes(entry.path);
      const isDir = entry.type === 'dir';
      const menuGroups = contextMenuModel('item', { ...ctx, entries: isSel ? selected : [entry] });
      return {
        selected: isSel,
        dragging: !!draggingPaths?.includes(entry.path),
        dropState: isDir ? dropStateFor(entry.path) : null,
        root: {
          ref: (el) => (el ? itemRefs.current.set(entry.path, el) : itemRefs.current.delete(entry.path)),
          role: view === 'grid' ? 'option' : 'row',
          'aria-selected': isSel,
          'aria-label': `${entry.name}${isDir ? ', folder' : ''}`,
          tabIndex: selection.focus === entry.path || (!selection.focus && order[0] === entry.path) ? 0 : -1,
          'data-entry-path': entry.path,
          'data-entry-type': entry.type,
          ...(isDir ? { 'data-drop-dir': entry.path, 'data-drop-kind': 'folder' } : {}),
          draggable: !touch,
          onPointerDown: () => prefetchTicket(entry),
          onClick: (e) => {
            if (e.detail > 1) return;
            select((s) => clickSelect(s, entry.path, { order, toggle: e.metaKey || e.ctrlKey, range: e.shiftKey }));
          },
          onDoubleClick: () => openEntry(entry),
          onFocus: (e) => {
            if (e.target === e.currentTarget && selection.focus !== entry.path) select((s) => ({ ...s, focus: entry.path }));
          },
          onContextMenu: () => {
            setMenuScope('item');
            if (!isSel) select((s) => clickSelect(s, entry.path, { order }));
          },
          onDragStart: (e) => {
            const dragged = isSel ? selected : [entry];
            if (!isSel) select((s) => clickSelect(s, entry.path, { order }));
            setDraggingPaths(dragged.map((x) => x.path));
            dnd.startDrag(e, dragged);
          },
          onDragEnd: (e) => {
            setDraggingPaths(null);
            dnd.endDrag(e);
          },
        },
        checkbox: {
          'aria-label': `Select ${entry.name}`,
          tabIndex: -1,
          onClick: (e) => {
            e.stopPropagation();
            checkboxShift.current = e.shiftKey;
          },
          onChange: () => {
            const range = checkboxShift.current;
            checkboxShift.current = false;
            select((s) => toggleSelect(s, entry.path, { order, range }));
          },
        },
        menu: (
          <ItemMenuButton
            entry={entry}
            groups={menuGroups}
            onOpenChange={(o) => o && !isSel && select((s) => clickSelect(s, entry.path, { order }))}
            onSelect={(id) => runAction(id, isSel ? selected : [entry])}
          />
        ),
      };
    },
  };

  const upRow =
    path && path !== '/'
      ? { dir: listing?.parent || parentPath(path), onOpen: () => load(listing?.parent || parentPath(path)), dropState: dropStateFor(listing?.parent || parentPath(path)) }
      : null;
  const allState = allSelected(selection, order) ? 'all' : someSelected(selection, order) ? 'some' : 'none';

  // ── Render ───────────────────────────────────────────────────────────────
  const errCode = fileErrorCode(error);
  let body;
  if (!listing && loading) {
    body = <StateMessage icon={Loader2} spin title="Loading files…" />;
  } else if (mode === 'NONE' || errCode === 'FILE_TRANSFER_DISABLED') {
    body = (
      <StateMessage icon={FolderX} title="File transfer is not enabled">
        The access policy for this server does not allow file transfer, or an administrator turned it off for the
        organization. Ask an administrator if you need it.
      </StateMessage>
    );
  } else if (error && SFTP_UNAVAILABLE.has(errCode)) {
    body = (
      <StateMessage icon={ServerOff} title="SFTP is not available on this server" tone="error">
        The server accepted the connection but refused the SFTP subsystem. Ask its administrator to enable{' '}
        <code className="font-mono text-xs">Subsystem sftp</code> in sshd.
      </StateMessage>
    );
  } else if (error && !listing) {
    const denied = errCode === 'SFTP_PERMISSION_DENIED' || errCode === 'PERMISSION_DENIED';
    body = (
      <StateMessage
        icon={denied ? LockKeyhole : FolderX}
        tone={denied ? 'muted' : 'error'}
        title={denied ? 'Permission denied' : 'Could not open this folder'}
        actions={
          <>
            <ActionButton label="Go to home folder" onClick={() => load(undefined)} />
            <ActionButton label="Try again" variant="primary" onClick={() => load(browser.pendingPath || path)} />
          </>
        }
      >
        {denied ? 'The server does not let this account read that folder.' : messageFor(error, 'Failed to list files.')}
      </StateMessage>
    );
  } else if (listing) {
    const emptyFolder = (listing.entries || []).length === 0;
    const noMatches = !emptyFolder && entries.length === 0;
    const content =
      emptyFolder || noMatches ? (
        <>
          {upRow && view === 'list' && <FileListView entries={[]} item={item} sort={sort} onSort={onSort} allState="none" onToggleAll={() => {}} upRow={upRow} />}
          {noMatches ? (
            <StateMessage icon={SearchX} title="No matches" actions={<ActionButton label="Clear filter" onClick={() => setFilter('')} />}>
              Nothing in this folder matches “{filter}”.
            </StateMessage>
          ) : (
            <StateMessage
              icon={FolderOpen}
              title="This folder is empty"
              actions={
                st('upload').enabled ? (
                  <>
                    <ActionButton icon={Upload} label="Upload files" variant="primary" onClick={() => runAction('upload')} />
                    <ActionButton label="New folder" onClick={() => runAction('newFolder')} />
                  </>
                ) : null
              }
            >
              {st('upload').enabled ? 'Drop files or folders here, or use New.' : st('upload').reason}
            </StateMessage>
          )}
        </>
      ) : view === 'grid' ? (
        <FileGridView entries={entries} item={item} upRow={upRow} gridRef={gridRef} />
      ) : (
        <FileListView
          entries={entries}
          item={item}
          sort={sort}
          onSort={onSort}
          allState={allState}
          onToggleAll={() => select((s) => toggleAll(s, order))}
          upRow={upRow}
          compact={detailsOpen}
        />
      );

    body = (
      <ContextMenu modal={false}>
        <ContextMenuTrigger asChild>
          <div
            ref={scrollRef}
            className="relative min-h-0 flex-1 select-none overflow-auto"
            onContextMenuCapture={(e) => {
              if (!e.target.closest?.('[data-entry-path]')) {
                setMenuScope('background');
                select((s) => clearSelection(s));
              }
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget) select((s) => clearSelection(s));
            }}
          >
            {content}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-60">
          <MenuGroups
            groups={contextMenuModel(menuScope, ctx)}
            onSelect={(id) => runAction(id)}
          />
        </ContextMenuContent>
      </ContextMenu>
    );
  } else {
    body = <StateMessage icon={Loader2} spin title="Opening…" />;
  }

  const showTerminal = session.accessType !== 'FILES_ONLY' && !!session.accessRequestId && authMethod !== 'quick_connect';

  return (
    <div className="flex min-h-0 min-w-0 flex-1 gap-2">
      <section
        ref={rootRef}
        tabIndex={-1}
        aria-label={`Files on ${label}`}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card focus:outline-none"
        onKeyDown={onKeyDown}
        {...dnd.rootProps}
      >
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          <FilesBreadcrumb
            serverLabel={label}
            path={path}
            home={listing?.home}
            onNavigate={(p) => load(p)}
            dropDir={dnd.state.active ? dnd.state.dir : null}
            dropEnabled={dnd.state.enabled}
          />
          <AccessBadge mode={mode} accessType={session.accessType} endsAt={session.endsAt} />
          {showTerminal && (
            <ActionButton icon={SquareTerminal} label="Open in terminal" variant="ghost" onClick={onOpenInTerminal} />
          )}
        </header>

        {listing && mode !== 'NONE' && (
          <div className="shrink-0 border-b border-border px-3 py-2">
            {selected.length > 0 ? (
              <SelectionBar
                entries={selected}
                actions={{
                  download: st('download'),
                  downloadZip: st('downloadZip'),
                  move: st('move'),
                  rename: st('rename'),
                  delete: st('delete'),
                }}
                onDownload={() => runAction('download')}
                onDownloadZip={() => runAction('downloadZip')}
                onMove={() => runAction('move')}
                onRename={() => runAction('rename')}
                onDelete={() => runAction('delete')}
                onClear={() => select((s) => clearSelection(s))}
              />
            ) : (
              <FilesPageToolbar
                filter={filter}
                onFilter={setFilter}
                filterRef={filterRef}
                sort={sort}
                onSort={onSort}
                view={view}
                onView={onView}
                actions={{ newFolder: st('newFolder'), upload: st('upload'), uploadFolder: st('uploadFolder') }}
                onNewFolder={() => runAction('newFolder')}
                onUpload={() => runAction('upload')}
                onUploadFolder={() => runAction('uploadFolder')}
                onRefresh={refresh}
                refreshing={loading}
                onUp={() => upRow?.onOpen()}
                atRoot={!upRow}
                detailsOpen={detailsOpen}
                onToggleDetails={onToggleDetails}
              />
            )}
          </div>
        )}

        {listing && error && (
          <div role="alert" className="flex shrink-0 items-start gap-2 border-b border-border bg-destructive/5 px-3 py-2 text-xs text-destructive">
            <span className="min-w-0 flex-1">{messageFor(error)}</span>
            <button type="button" aria-label="Dismiss" onClick={() => load(path, { quiet: true })} className="shrink-0 hover:text-foreground">
              <X className="h-3 w-3" />
            </button>
          </div>
        )}

        {body}

        <DropOverlay state={dnd.state} currentDir={path} />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          data-testid="files-page-upload-input"
          onChange={(e) => {
            // A plain multi-file pick: every File has an empty webkitRelativePath.
            const tree = treeFromFileList(e.target.files);
            e.target.value = '';
            runUpload(path, tree);
          }}
        />
        <input
          ref={folderInputRef}
          type="file"
          multiple
          hidden
          webkitdirectory=""
          directory=""
          data-testid="files-page-folder-input"
          onChange={(e) => {
            const tree = treeFromFileList(e.target.files);
            e.target.value = '';
            runUpload(path, tree);
          }}
        />
      </section>

      {detailsOpen && listing && (
        <DetailsPane
          entries={selected}
          folder={{ name: path === '/' ? '/' : baseName(path), path, type: 'dir' }}
          transfers={transfers}
          onClose={onToggleDetails}
        />
      )}

      <NameDialog
        open={newFolderOpen}
        title="New folder"
        label={`Folder name in ${path || ''}`}
        submitLabel="Create"
        errorMessage={(err) => messageFor(err, 'Could not create the folder.')}
        onClose={() => {
          setNewFolderOpen(false);
          refocusIfLost();
        }}
        onSubmit={async (name) => {
          await makeDirectory(sessionId, joinPath(path, name));
          setNewFolderOpen(false);
          restoreFocusAfterLoad(joinPath(path, name));
          recordTransfer({ action: 'session.file.mkdir', path: joinPath(path, name) });
          refresh();
        }}
      />
      <NameDialog
        open={!!renameTarget}
        title={`Rename ${renameTarget?.name || ''}`}
        label="New name"
        initialValue={renameTarget?.name || ''}
        submitLabel="Rename"
        errorMessage={(err) => messageFor(err, 'Rename failed.')}
        onClose={() => {
          setRenameTarget(null);
          refocusIfLost();
        }}
        onSubmit={async (name) => {
          const to = joinPath(parentPath(renameTarget.path), name);
          if (name !== renameTarget.name) {
            await renameFile(sessionId, { from: renameTarget.path, to });
            recordTransfer({ action: 'session.file.rename', path: `${renameTarget.path} → ${to}` });
          }
          restoreFocusAfterLoad(to);
          setRenameTarget(null);
          refresh();
        }}
      />
      <ConfirmDialog
        open={!!deleteTargets}
        title={deleteTargets?.length > 1 ? `Delete ${deleteTargets.length} items` : `Delete ${deleteTargets?.[0]?.type === 'dir' ? 'folder' : 'file'}`}
        message={
          deleteTargets
            ? `${deleteTargets.length === 1 ? `Delete ${deleteTargets[0].path}` : `Delete ${deleteTargets.length} items from ${path}`} on the server?${
                deleteTargets.some((e) => e.type === 'dir') ? ' Folders are deleted with everything inside them.' : ''
              } This cannot be undone.`
            : ''
        }
        confirmLabel="Delete"
        variant="destructive"
        onConfirm={() => {
          restoreFocusAfterLoad(null);
          doDelete(deleteTargets);
        }}
        onCancel={() => {
          setDeleteTargets(null);
          refocusIfLost();
        }}
      />
      <MoveDialog
        open={!!moveTargets}
        sessionId={sessionId}
        paths={moveTargets || []}
        startDir={path}
        onClose={() => {
          setMoveTargets(null);
          refocusIfLost();
        }}
        onMove={async (dir) => {
          const ok = await doMove(moveTargets, dir);
          if (ok) {
            restoreFocusAfterLoad(null);
            setMoveTargets(null);
          }
        }}
      />
    </div>
  );
}

export default FilesBrowser;
