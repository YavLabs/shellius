import api from './api';

/**
 * filesSessionService — Files sessions: an SSH connection with an SFTP
 * channel and no shell (docs/plans/2.2.0-files-page.md "Files sessions").
 *
 * A Files session is a hub session of `kind: "files"`. Every file operation
 * reuses fileTransferService on its id (`/api/terminal/sessions/:id/files…`),
 * so policy modes, limits and auditing are the same as in the terminal's
 * Files panel. Sessions end on access expiry / revoke, on close, or after
 * `fileTransfer.filesIdleMinutes` without file activity — the page sends a
 * keep-alive while it is visible.
 */

const unwrap = (r) => r.data?.data ?? r.data;

/**
 * POST /files/sessions { requestId, principal? } | { ticket } (Quick Connect)
 * → 201 { session: <hub public shape incl. kind, accessType, fileTransfer> }
 */
export const openFilesSession = (body) =>
  api.post('/files/sessions', body).then((r) => {
    const d = unwrap(r);
    return d?.session ?? d;
  });

/** GET /files/sessions → the caller's open Files sessions. */
export const listFilesSessions = () =>
  api.get('/files/sessions').then((r) => {
    const d = unwrap(r);
    return d?.sessions ?? (Array.isArray(d) ? d : []);
  });

/** POST /files/sessions/:id/keepalive → { endsAt, idleEndsAt } */
export const keepAliveFilesSession = (id) =>
  api.post(`/files/sessions/${encodeURIComponent(id)}/keepalive`).then(unwrap);

/** DELETE /files/sessions/:id → { session } */
export const closeFilesSession = (id) =>
  api.delete(`/files/sessions/${encodeURIComponent(id)}`).then((r) => {
    const d = unwrap(r);
    return d?.session ?? d;
  });

export default { openFilesSession, listFilesSessions, keepAliveFilesSession, closeFilesSession };
