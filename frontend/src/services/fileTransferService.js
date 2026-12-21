import api from './api';

/**
 * fileTransferService — REST client for file transfer over a live terminal
 * session (docs/plans/2.2.0-file-transfer-contract.md §3–§4).
 *
 * Every file call is scoped to a hub session id (the same id the workspace
 * tab holds as `sessionId`). The backend opens an SFTP channel on that
 * session's SSH connection, so the server's own file permissions apply.
 *
 * Downloads never go through axios: a ticket is minted here and the browser
 * navigates to the returned url (see lib/fileTransfer.js startNativeDownload),
 * so multi-GB files stream straight to disk with native resume.
 */

const unwrap = (r) => r.data?.data ?? r.data;
const filesBase = (sessionId) => `/terminal/sessions/${encodeURIComponent(sessionId)}/files`;
const uploadBase = (sessionId, uploadId) =>
  `${filesBase(sessionId)}/uploads/${encodeURIComponent(uploadId)}`;

// ── Browsing ────────────────────────────────────────────────────────────────

/**
 * GET /sessions/:id/files?path= → { path, home, parent, entries, fileTransfer }.
 * `path` omitted = the SFTP home directory.
 */
export const listFiles = (sessionId, path, { signal } = {}) =>
  api.get(filesBase(sessionId), { params: path ? { path } : {}, signal }).then(unwrap);

/** GET /sessions/:id/files/stat?path= → { entry } */
export const statFile = (sessionId, path) =>
  api.get(`${filesBase(sessionId)}/stat`, { params: { path } }).then((r) => unwrap(r)?.entry);

// ── Changes (FULL mode only) ────────────────────────────────────────────────

/** POST /sessions/:id/files/mkdir { path } → { entry } */
export const makeDirectory = (sessionId, path) =>
  api.post(`${filesBase(sessionId)}/mkdir`, { path }).then((r) => unwrap(r)?.entry);

/** POST /sessions/:id/files/rename { from, to, overwrite } → { entry } */
export const renameFile = (sessionId, { from, to, overwrite = false }) =>
  api.post(`${filesBase(sessionId)}/rename`, { from, to, overwrite }).then((r) => unwrap(r)?.entry);

/** DELETE /sessions/:id/files?path= → { path } (file, symlink or empty dir) */
export const deleteFile = (sessionId, path) =>
  api.delete(filesBase(sessionId), { params: { path } }).then(unwrap);

// ── Chunked uploads (FULL mode only) ────────────────────────────────────────

/** POST /sessions/:id/files/uploads { path, size, overwrite } → { uploadId, chunkBytes, chunkCount, partPath } */
export const createUpload = (sessionId, { path, size, overwrite = false }) =>
  api.post(`${filesBase(sessionId)}/uploads`, { path, size, overwrite }).then(unwrap);

/**
 * PUT /sessions/:id/files/uploads/:uploadId/chunks/:index
 * Raw bytes, `X-Chunk-Sha256` = lowercase hex SHA-256 of exactly those bytes.
 * Idempotent: re-sending a received chunk with the same hash is a 200.
 * → { index, received }
 */
export const uploadChunk = (sessionId, uploadId, index, data, sha256, { signal, onUploadProgress } = {}) =>
  api
    .put(`${uploadBase(sessionId, uploadId)}/chunks/${index}`, data, {
      headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': sha256 },
      // Never let axios try to serialise the body.
      transformRequest: [(body) => body],
      signal,
      onUploadProgress,
    })
    .then(unwrap);

/** GET /sessions/:id/files/uploads/:uploadId → { uploadId, path, size, chunkBytes, chunkCount, received:[indices] } */
export const getUpload = (sessionId, uploadId) => api.get(uploadBase(sessionId, uploadId)).then(unwrap);

/** POST /sessions/:id/files/uploads/:uploadId/complete → { entry, manifestSha256 } */
export const completeUpload = (sessionId, uploadId) =>
  api.post(`${uploadBase(sessionId, uploadId)}/complete`).then(unwrap);

/** DELETE /sessions/:id/files/uploads/:uploadId → { uploadId } (aborts, deletes the part file) */
export const abortUpload = (sessionId, uploadId) => api.delete(uploadBase(sessionId, uploadId)).then(unwrap);

// ── Downloads ───────────────────────────────────────────────────────────────

/**
 * POST /sessions/:id/files/download-ticket { path, kind: 'file'|'zip' }
 * → { ticket, url, expiresAt, size? }. The url is the credential (10 min).
 */
export const createDownloadTicket = (sessionId, { path, kind = 'file' }) =>
  api.post(`${filesBase(sessionId)}/download-ticket`, { path, kind }).then(unwrap);

// ── Org settings ────────────────────────────────────────────────────────────

/** GET /org/file-transfer-settings → { enabled, maxBytes, chunkBytes, defaultMode, quickConnectMode, zipMaxFiles } */
export const getFileTransferSettings = () =>
  api.get('/org/file-transfer-settings').then((r) => {
    const d = unwrap(r);
    return d?.settings ?? d;
  });

/** PUT /org/file-transfer-settings (body = the whole settings object) */
export const updateFileTransferSettings = (settings) =>
  api.put('/org/file-transfer-settings', settings).then((r) => {
    const d = unwrap(r);
    return d?.settings ?? d;
  });

export default {
  listFiles,
  statFile,
  makeDirectory,
  renameFile,
  deleteFile,
  createUpload,
  uploadChunk,
  getUpload,
  completeUpload,
  abortUpload,
  createDownloadTicket,
  getFileTransferSettings,
  updateFileTransferSettings,
};
