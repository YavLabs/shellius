/**
 * Pure helpers for the Files panel and the file-transfer settings UI
 * (docs/plans/2.2.0-file-transfer-contract.md). No React, so they are unit
 * tested directly.
 */

// ── Modes ───────────────────────────────────────────────────────────────────

/** Effective mode of a live session (hub `fileTransfer.mode`). */
export const SESSION_MODES = { NONE: 'NONE', DOWNLOAD: 'DOWNLOAD', FULL: 'FULL' };

/** AccessPolicy.fileTransfer values, with the copy the policy form shows. */
export const POLICY_FILE_TRANSFER_OPTIONS = [
  { value: 'DISABLED', label: 'Disabled', help: 'No Files panel for sessions under this policy.' },
  { value: 'DOWNLOAD_ONLY', label: 'Download only', help: 'Browse and download files. No upload or changes.' },
  {
    value: 'UPLOAD_ON_REQUEST',
    label: 'Upload on request',
    help: 'Download always. Upload only when the requester asks for it and the request is approved with it.',
  },
  { value: 'FULL', label: 'Full', help: 'Browse, download, upload, rename, delete and create folders.' },
];

/** Modes the org settings accept for `defaultMode` / `quickConnectMode`. */
export const ORG_FILE_TRANSFER_MODE_OPTIONS = POLICY_FILE_TRANSFER_OPTIONS.filter((o) => o.value !== 'UPLOAD_ON_REQUEST');

export const DEFAULT_FILE_TRANSFER_SETTINGS = {
  enabled: true,
  maxBytes: 10737418240,
  chunkBytes: 16777216,
  defaultMode: 'DOWNLOAD_ONLY',
  quickConnectMode: 'DOWNLOAD_ONLY',
  zipMaxFiles: 50000,
};

export const MIN_CHUNK_BYTES = 1024 * 1024;
export const MAX_CHUNK_BYTES = 90 * 1024 * 1024;

export const canDownload = (mode) => mode === SESSION_MODES.DOWNLOAD || mode === SESSION_MODES.FULL;
export const canModify = (mode) => mode === SESSION_MODES.FULL;

/** Human label for an AccessRequest.fileTransferMode (null while pending). */
export function fileTransferModeLabel(mode) {
  if (mode === 'FULL') return 'Upload and download';
  if (mode === 'DOWNLOAD') return 'Download only';
  if (mode === 'NONE') return 'No file transfer';
  return null;
}

/**
 * How the request form shows "I need to upload files" for an intent's
 * `fileTransfer` (the matched policy's FileTransferPolicy, or the org default):
 *   hidden                  DISABLED / DOWNLOAD_ONLY / unknown
 *   shown, user's choice    UPLOAD_ON_REQUEST
 *   shown, ticked, locked   FULL ("Upload is allowed by policy")
 */
export function uploadCheckboxState(policyFileTransfer) {
  // `send`: whether the request carries fileUploadRequested at all (only the
  // modes where asking for upload means something). The other known modes
  // still show the option, disabled, with the reason — hiding it left people
  // wondering where the upload choice had gone.
  if (policyFileTransfer === 'UPLOAD_ON_REQUEST')
    return { visible: true, locked: false, checked: null, send: true, note: null };
  if (policyFileTransfer === 'FULL')
    return { visible: true, locked: true, checked: true, send: true, note: 'Upload is allowed by policy.' };
  if (policyFileTransfer === 'DOWNLOAD_ONLY')
    return {
      visible: true,
      locked: true,
      checked: false,
      send: false,
      note: 'Not available for this server: its access policy allows downloads only. An admin can set the policy’s File transfer to “Upload on request” or “Full”.',
    };
  if (policyFileTransfer === 'DISABLED')
    return {
      visible: true,
      locked: true,
      checked: false,
      send: false,
      note: 'File transfer is turned off for this server by its access policy (or for the whole organization).',
    };
  return { visible: false, locked: false, checked: false, send: false, note: null };
}

// ── Formatting ──────────────────────────────────────────────────────────────

const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** 1536 → "1.5 KB" (binary multiples, the way file managers show sizes). */
export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  let v = n;
  let i = 0;
  while (v >= 1024 && i < UNITS.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${UNITS[i]}`;
}

export function formatSpeed(bytesPerSecond) {
  if (!bytesPerSecond || !Number.isFinite(bytesPerSecond)) return '';
  return `${formatBytes(Math.round(bytesPerSecond))}/s`;
}

/** Seconds → "45 s left" / "3 min left" / "1 h 5 min left". */
export function formatEta(seconds) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '';
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s left`;
  const min = Math.round(seconds / 60);
  if (min < 60) return `${min} min left`;
  return `${Math.floor(min / 60)} h ${min % 60} min left`;
}

// ── Paths (POSIX, as the target sees them) ──────────────────────────────────

export function joinPath(dir, name) {
  if (!dir) return name;
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

export function parentPath(path) {
  if (!path || path === '/') return '/';
  const trimmed = path.replace(/\/+$/, '');
  const i = trimmed.lastIndexOf('/');
  return i <= 0 ? '/' : trimmed.slice(0, i);
}

export function baseName(path) {
  const trimmed = String(path || '').replace(/\/+$/, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || '/';
}

/** "/home/a/b" → [{ name: '/', path: '/' }, { name: 'home', path: '/home' }, ...] */
export function pathSegments(path) {
  const parts = String(path || '/').split('/').filter(Boolean);
  const out = [{ name: '/', path: '/' }];
  let acc = '';
  for (const p of parts) {
    acc += `/${p}`;
    out.push({ name: p, path: acc });
  }
  return out;
}

/** A name the user typed for a new folder / rename: one path segment, no tricks. */
export function validEntryName(name) {
  const n = String(name || '').trim();
  if (!n) return 'Enter a name.';
  if (n === '.' || n === '..') return 'That name is reserved.';
  if (n.includes('/')) return 'Names cannot contain "/".';
  if (n.includes('\0')) return 'Invalid name.';
  return null;
}

// ── Errors ──────────────────────────────────────────────────────────────────

const ERROR_MESSAGES = {
  FILE_TRANSFER_DISABLED: 'File transfer is turned off for this session.',
  UPLOAD_NOT_ALLOWED: 'Upload is not granted on this access request.',
  PATH_NOT_FOUND: 'That file or folder no longer exists.',
  PERMISSION_DENIED: 'The server refused access to this path (permission denied).',
  SFTP_PERMISSION_DENIED: 'The server refused access to this path (permission denied).',
  ALREADY_EXISTS: 'Something with that name already exists here.',
  NOT_EMPTY: 'The folder is not empty. Only empty folders can be deleted.',
  NOT_A_DIRECTORY: 'That path is not a folder.',
  IS_A_DIRECTORY: 'That path is a folder, not a file.',
  FILE_TOO_LARGE: 'The file is larger than this organization allows.',
  ZIP_LIMIT_EXCEEDED: 'The folder is too big to download as a zip (too many files or too many bytes).',
  CHUNK_SIZE_MISMATCH: 'The upload got out of step with the server. Try again.',
  CHUNK_HASH_MISMATCH: 'Part of the upload was corrupted on the way. Try again.',
  UPLOAD_NOT_FOUND: 'The upload expired or was cancelled on the server.',
  UPLOAD_INCOMPLETE: 'The server is still missing parts of the upload.',
  UPLOAD_COMPLETING: 'The server is already finishing this upload. Wait a moment and refresh.',
  CHUNK_CONFLICT: 'The file changed while it was being uploaded. Start the upload again.',
  TOO_MANY_TRANSFERS: 'Too many transfers are running (at most 3 per session, 6 across your sessions). Wait for one to finish.',
  CHUNK_IN_PROGRESS: 'Part of this upload is still being received. Try again in a moment.',
  TOKEN_NOT_ALLOWED_HERE: 'API tokens cannot be used for file transfer.',
  TICKET_INVALID: 'The download link expired. Try again.',
  SESSION_NOT_FOUND: 'The session has ended.',
  SESSION_FORBIDDEN: 'This session belongs to someone else.',
  MANIFEST_MISMATCH: 'Uploaded, but the integrity check did not match. Check the file on the server.',
};

export function fileErrorCode(err) {
  return err?.code && ERROR_MESSAGES[err.code] ? err.code : err?.response?.data?.error?.code || err?.code || null;
}

/** A sentence for the user, from an axios error / chunkedUpload error. */
export function fileErrorMessage(err, fallback = 'Something went wrong.') {
  const code = fileErrorCode(err);
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  if (err?.response?.data?.error?.message) return err.response.data.error.message;
  if (err && !err.response && (err.code === 'ERR_NETWORK' || err.message === 'Network Error')) {
    return 'Network error. Check your connection.';
  }
  return err?.message || fallback;
}

/** Errors that mean "this session can no longer do files at all". */
export const isSessionGoneError = (err) => {
  const code = fileErrorCode(err);
  return code === 'SESSION_NOT_FOUND' || code === 'SESSION_FORBIDDEN';
};

// ── Native download ─────────────────────────────────────────────────────────

/**
 * The ticket url is relative to the site (`/api/file-download?t=…`). When the
 * API lives on another origin (VITE_API_URL absolute), resolve it there.
 */
export function resolveDownloadUrl(url, apiBase = import.meta.env.VITE_API_URL || '/api') {
  if (!url) return url;
  if (/^https?:\/\//i.test(url)) return url;
  if (/^https?:\/\//i.test(apiBase)) return new URL(url, apiBase).href;
  return url;
}

/**
 * Hand the url to the browser's own download manager: hidden anchor click,
 * so the file streams to disk (and a paused download can be resumed by the
 * browser through Range requests) instead of being buffered into memory.
 */
export function startNativeDownload(url, filename) {
  const a = document.createElement('a');
  a.href = resolveDownloadUrl(url);
  if (filename) a.download = filename;
  a.rel = 'noopener';
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

// ── Session transfer history (Session.metadata.fileTransfers) ──────────────

const ACTION_LABELS = {
  'session.file.download': 'Downloaded',
  'session.file.download_zip': 'Downloaded as zip',
  'session.file.upload': 'Uploaded',
  'session.file.mkdir': 'Created folder',
  'session.file.rename': 'Renamed',
  'session.file.delete': 'Deleted',
};

export function transferActionLabel(action) {
  if (!action) return 'Transfer';
  if (ACTION_LABELS[action]) return ACTION_LABELS[action];
  const short = String(action).replace(/^session\.file\./, '');
  return ACTION_LABELS[`session.file.${short}`] || short.replace(/_/g, ' ');
}
