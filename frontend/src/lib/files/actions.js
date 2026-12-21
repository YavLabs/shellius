import { SESSION_MODES } from '@/lib/fileTransfer';

/**
 * What each Files-page action may do for a given selection and session mode
 * (docs/plans/2.2.0-file-transfer-contract.md §2, 2.2.0-files-page.md). The
 * selection bar, the context menu, keyboard shortcuts and the drop targets
 * all read this, so a disabled action has the same reason everywhere. The
 * API enforces the same rules; this only avoids offering what would fail.
 */

export const ZIP_ITEMS_MAX = 1000;

export const NONE_REASON = 'File transfer is not enabled for this access.';

/** Why changes are refused in DOWNLOAD mode, worded for the session's origin. */
export function readOnlyReason({ authMethod } = {}) {
  return authMethod === 'quick_connect'
    ? 'Quick Connect sessions are download only'
    : 'Download only: upload and changes were not granted on this access request';
}

const ok = { enabled: true, reason: null };
const no = (reason) => ({ enabled: false, reason });

const downloadable = (e) => e.type === 'file' || e.type === 'dir';

/**
 * @param {string} action  open | download | downloadZip | move | rename | delete
 *                         | copyPath | newFolder | upload | uploadFolder | refresh | details
 * @param {object} ctx     { mode, entries: selected Entry[], authMethod }
 * @returns {{ enabled: boolean, reason: string|null }}
 */
export function actionState(action, { mode, entries = [], authMethod } = {}) {
  const n = entries.length;
  const canRead = mode === SESSION_MODES.DOWNLOAD || mode === SESSION_MODES.FULL;
  const canWrite = mode === SESSION_MODES.FULL;
  const writeReason = mode === SESSION_MODES.NONE || !mode ? NONE_REASON : `${readOnlyReason({ authMethod })}.`;

  switch (action) {
    case 'open':
      if (n !== 1) return no('Select one item.');
      if (entries[0].type === 'dir') return ok;
      return canRead && entries[0].type === 'file' ? ok : no(canRead ? 'This item cannot be opened.' : NONE_REASON);
    case 'download': {
      if (!canRead) return no(NONE_REASON);
      if (n !== 1) return no('Select one file. Use Download as zip for several items.');
      if (entries[0].type !== 'file') {
        return no(entries[0].type === 'dir' ? 'Folders download as a zip.' : 'Only files and folders can be downloaded.');
      }
      return ok;
    }
    case 'downloadZip': {
      if (!canRead) return no(NONE_REASON);
      if (n === 0) return no('Select something to download.');
      if (n === 1 && entries[0].type === 'file') return no('Download the file directly.');
      if (!entries.every(downloadable)) return no('Links and special files cannot be zipped.');
      if (n > ZIP_ITEMS_MAX) return no(`A zip can hold at most ${ZIP_ITEMS_MAX.toLocaleString()} selected items.`);
      return ok;
    }
    case 'move':
      if (!canWrite) return no(writeReason);
      return n > 0 ? ok : no('Select something to move.');
    case 'rename':
      if (!canWrite) return no(writeReason);
      return n === 1 ? ok : no('Select one item to rename.');
    case 'delete':
      if (!canWrite) return no(writeReason);
      return n > 0 ? ok : no('Select something to delete.');
    case 'copyPath':
      return n === 1 ? ok : no('Select one item.');
    case 'newFolder':
    case 'upload':
    case 'uploadFolder':
      return canWrite ? ok : no(writeReason);
    case 'refresh':
    case 'details':
      return ok;
    default:
      return no('Unknown action.');
  }
}

/** Can anything be dropped here (desktop upload or internal move)? */
export function dropState({ mode, authMethod, kind } = {}) {
  if (mode === SESSION_MODES.FULL) return ok;
  if (mode === SESSION_MODES.NONE || !mode) return no(NONE_REASON);
  return no(
    kind === 'internal'
      ? `Moving is not allowed. ${readOnlyReason({ authMethod })}.`
      : `Uploading is not allowed. ${readOnlyReason({ authMethod })}.`
  );
}

/**
 * The right-click menu as data: groups of { id, label, shortcut?, destructive?,
 * enabled, reason }. `scope` is 'item' (right-click on an entry: acts on the
 * selection, which the page makes include that entry) or 'background'
 * (right-click on empty space: acts on the folder).
 */
export function contextMenuModel(scope, ctx) {
  const st = (id) => actionState(id, ctx);
  const item = (id, label, extra = {}) => ({ id, label, ...st(id), ...extra });
  if (scope === 'background') {
    return [
      [item('newFolder', 'New folder', { shortcut: 'Shift+N' }), item('upload', 'Upload files'), item('uploadFolder', 'Upload folder')],
      [item('refresh', 'Refresh', { shortcut: 'R' })],
    ];
  }
  const entries = ctx.entries || [];
  const single = entries.length === 1 ? entries[0] : null;
  const open = single && (single.type === 'dir' || single.type === 'file')
    ? [item('open', single.type === 'dir' ? 'Open' : 'Download', { shortcut: 'Enter' })]
    : [];
  // A single file's "Open" already downloads it; offer zip for the rest.
  const download =
    single && single.type === 'file'
      ? []
      : [item('downloadZip', entries.length > 1 ? `Download ${entries.length} items as zip` : 'Download as zip')];
  return [
    [...open, ...download],
    [
      item('rename', 'Rename', { shortcut: 'F2' }),
      item('move', 'Move to…', { shortcut: 'M' }),
      item('copyPath', 'Copy path'),
    ],
    [item('details', 'Details', { shortcut: 'I' })],
    [item('delete', entries.length > 1 ? `Delete ${entries.length} items` : 'Delete', { shortcut: 'Del', destructive: true })],
  ].filter((g) => g.length > 0);
}

/** Session-level state shown in the header badge: label + tone. */
export function modeBadge(mode) {
  if (mode === SESSION_MODES.FULL) return { label: 'Upload and download', tone: 'success' };
  if (mode === SESSION_MODES.DOWNLOAD) return { label: 'Download only', tone: 'warning' };
  if (mode === SESSION_MODES.NONE) return { label: 'No file transfer', tone: 'danger' };
  return { label: 'Connecting…', tone: 'neutral' };
}
