/**
 * filesSessionService.js
 *
 * Files page sessions (2.2.0, docs/plans/2.2.0-files-page.md): an SSH
 * connection whose only use is an SFTP channel — no shell, no stream, no
 * sockets, no recording. The connection target is resolved by the same
 * module as the web terminal (connectionTarget.js: access-request checks,
 * customer scope, Keystore identity or ephemeral certificate, Quick Connect
 * ticket, host-key pinning), so the two cannot drift apart.
 *
 * Once open, the session is an ordinary hub record of kind `files`: every
 * file operation is the existing /api/terminal/sessions/:id/files… API and
 * /api/file-download (policy modes, limits, audit unchanged). It ends on
 * close, after `fileTransfer.filesIdleMinutes` without file activity, and
 * like terminals on access expiry/revocation, user revocation, admin
 * terminate and shutdown (terminalHub).
 */

import logger from '../utils/logger.js';
import ApiError from '../utils/ApiError.js';
import * as sshConnect from './sshConnect.js';
import * as sessionService from './sessionService.js';
import * as hub from './terminalHub.js';
import * as sftpService from './sftpService.js';
import * as target from './connectionTarget.js';
import { log as auditLog, ACTIONS } from './auditService.js';
import prisma from '../config/db.js';

function mapHubError(err) {
  if (err instanceof hub.HubError) return new ApiError(err.httpStatus, err.message, { code: err.code });
  return err;
}

// ---------------------------------------------------------------------------
// Caps and reuse (security review #2, finding 2)
//
// Every open mints a certificate (or uses a stored identity) and holds an SSH
// connection, an SFTP channel and a Session row for up to filesIdleMinutes.
// So: the same user + access request + principal gets the session that is
// already open (POST returns it, nothing new is issued), and there are hard
// caps on what one user may hold — counted with the opens still in flight,
// so parallel POSTs can't race past them.
// ---------------------------------------------------------------------------

/** Live Files sessions one user may hold (all servers). */
export const MAX_FILES_SESSIONS_PER_USER = 10;
/** Live Files sessions on one access request (e.g. two different principals). */
export const MAX_FILES_SESSIONS_PER_REQUEST = 2;

/** `${orgId}:${userId}` -> { total, byRequest: Map<requestId, n> } — opens in flight. */
const pendingOpens = new Map();
/** `${orgId}:${userId}:${requestId}:${principal}` -> Promise of the open in flight. */
const inflightByKey = new Map();

const userKey = (orgId, userId) => `${orgId}:${userId}`;
const reuseKey = (orgId, userId, requestId, principal) => `${orgId}:${userId}:${requestId}:${principal || ''}`;

function tooMany(message, details) {
  return new ApiError(429, message, { code: 'TOO_MANY_SESSIONS', details });
}

/** Reserve a slot under the caps (synchronously). @returns {() => void} release */
function reserve({ orgId, userId, requestId }) {
  const live = hub.liveRecords(userId, orgId, { kind: 'files' });
  const key = userKey(orgId, userId);
  const p = pendingOpens.get(key) || { total: 0, byRequest: new Map() };
  if (live.length + p.total >= MAX_FILES_SESSIONS_PER_USER) {
    throw tooMany(
      `You already have ${MAX_FILES_SESSIONS_PER_USER} servers open in Files. Close one before opening another.`,
      { max: MAX_FILES_SESSIONS_PER_USER, scope: 'user' }
    );
  }
  if (requestId) {
    const onRequest = live.filter((r) => r.meta.accessRequestId === requestId).length + (p.byRequest.get(requestId) || 0);
    if (onRequest >= MAX_FILES_SESSIONS_PER_REQUEST) {
      throw tooMany(
        `This access request already has ${MAX_FILES_SESSIONS_PER_REQUEST} Files sessions open. Close one before opening another.`,
        { max: MAX_FILES_SESSIONS_PER_REQUEST, scope: 'request' }
      );
    }
  }
  p.total += 1;
  if (requestId) p.byRequest.set(requestId, (p.byRequest.get(requestId) || 0) + 1);
  pendingOpens.set(key, p);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    p.total -= 1;
    if (requestId) {
      const n = (p.byRequest.get(requestId) || 1) - 1;
      if (n <= 0) p.byRequest.delete(requestId);
      else p.byRequest.set(requestId, n);
    }
    if (p.total <= 0) pendingOpens.delete(key);
  };
}

/**
 * A live Files session of this user for the same access request and
 * principal (a Keystore server ignores the principal, so any of its sessions
 * on the request matches).
 */
function findReusable({ orgId, userId, requestId, principal }) {
  const want = principal || null;
  return hub
    .liveRecords(userId, orgId, { kind: 'files' })
    .filter((r) => r.meta.accessRequestId === requestId)
    .filter((r) => r.meta.authMethod === 'credential' || (r.meta.principal || null) === want)
    .sort((a, b) => b.startedAt - a.startedAt)[0] || null;
}

/**
 * Hand back an already-open session — after the same access checks as a new
 * open (still approved, unexpired, SSH, in scope), so reuse never outlives
 * the grant by even the watcher's 30 s.
 */
async function reuse(rec, { user, orgId, scope, requestId }) {
  try {
    await target.checkAccessRequest({
      purpose: 'files',
      userId: user.userId,
      orgId,
      permissions: user.permissions,
      scope,
      requestId,
    });
  } catch (err) {
    if (err instanceof target.ConnectError) throw err.toApiError();
    throw err;
  }
  if (rec.ended) return null;
  hub.touch(rec.id);
  logger.info('filesSessionService: reusing open files session', { sessionId: rec.id, orgId, userId: user.userId });
  const [shape] = await sftpService.decorateSessions(orgId, [hub.getPublic(rec.id, { userId: user.userId, orgId }, { kind: 'files' })]);
  return { ...shape, reused: true };
}

/**
 * Open a Files session for the caller — or, for an access request, return
 * the caller's live session for the same request + principal (`reused:
 * true`). 429 TOO_MANY_SESSIONS past the caps above.
 *
 * @param {object} p
 * @param {{ userId: string, role: string, permissions: Set<string> }} p.user - req.user (auth middleware already checked liveness)
 * @param {string} p.orgId
 * @param {object} p.scope           - req.scope
 * @param {string} [p.requestId]
 * @param {string} [p.principal]
 * @param {string} [p.ticket]        - Quick Connect ticket
 * @param {string} [p.ip]
 * @param {string} [p.userAgent]
 * @returns {Promise<object>} hub public shape (kind 'files'), live settings overlaid
 */
export async function open(params) {
  const { user, orgId, requestId, principal, ticket } = params;
  const userId = user.userId;

  if (requestId && !ticket) {
    const existing = findReusable({ orgId, userId, requestId, principal });
    if (existing) {
      const shape = await reuse(existing, params);
      if (shape) return shape;
    }
    // Two opens racing for the same request + principal: the second waits
    // for the first and gets its session instead of a second certificate.
    const key = reuseKey(orgId, userId, requestId, principal);
    const inflight = inflightByKey.get(key);
    if (inflight) {
      const first = await inflight.catch(() => null);
      const rec = first && hub.get(first.id);
      if (rec && !rec.ended) {
        const shape = await reuse(rec, params);
        if (shape) return shape;
      }
    }
    const release = reserve({ orgId, userId, requestId });
    const run = openNew(params);
    inflightByKey.set(key, run);
    try {
      return await run;
    } finally {
      release();
      if (inflightByKey.get(key) === run) inflightByKey.delete(key);
    }
  }

  const release = reserve({ orgId, userId, requestId: null });
  try {
    return await openNew(params);
  } finally {
    release();
  }
}

async function openNew({ user, orgId, scope, requestId, principal, ticket, ip = null, userAgent = null }) {
  const userId = user.userId;

  let resolved;
  try {
    resolved = await target.resolveTarget({
      purpose: 'files',
      userId,
      orgId,
      role: user.role,
      permissions: user.permissions,
      scope,
      requestId,
      principal,
      ticket,
    });
  } catch (err) {
    if (err instanceof target.ConnectError) throw err.toApiError();
    throw err;
  }
  const { connect, pinServer, sessionMeta, credentialIdToBump } = resolved;

  let client;
  let hostKeyInfo = null;
  try {
    ({ client } = await sshConnect.connectSsh({ ...connect, onHostKey: (hk) => { hostKeyInfo = hk; } }));
  } catch (err) {
    const message = target.humanizeConnectError(err, sessionMeta.authMethod, sessionMeta.targetHost);
    target.recordConnectOutcome(sessionMeta, { status: 'failed', error: message });
    throw new ApiError(502, message, { code: 'SSH_CONNECT_FAILED' });
  }
  const closeClient = () => {
    try { client.end(); } catch { /* ignore */ }
  };

  try {
    await target.verifyHostKey({ connect, pinServer, hostKeyInfo });
  } catch (err) {
    closeClient();
    throw new ApiError(409, err.message, { code: err.code || 'HOST_KEY_MISMATCH' });
  }

  let session;
  try {
    session = await sessionService.create({
      orgId,
      userId,
      serverId: sessionMeta.serverId || null,
      certificateId: sessionMeta.certificateId || null,
      accessRequestId: sessionMeta.accessRequestId || null,
      sessionType: 'SFTP',
      authMethod: sessionMeta.authMethod,
      targetHost: sessionMeta.targetHost,
      targetPort: sessionMeta.targetPort,
      targetUser: sessionMeta.targetUser,
      clientIp: ip,
      userAgent,
      metadata: {
        kind: 'files',
        host: sessionMeta.targetHost,
        port: sessionMeta.targetPort,
        username: sessionMeta.targetUser,
        accessType: sessionMeta.accessType || 'SHELL',
        ...(sessionMeta.principal ? { principal: sessionMeta.principal } : {}),
        ...(sessionMeta.authMethod === 'quick_connect'
          ? {
              quickConnect: {
                authType: sessionMeta.quickConnectAuthType || null,
                credentialId: sessionMeta.quickConnectCredentialId || null,
                ...(sessionMeta.personalHostId ? { personalHostId: sessionMeta.personalHostId } : {}),
              },
            }
          : {}),
      },
    });
  } catch (err) {
    logger.error('filesSessionService: failed to create session row', { error: err.message });
    closeClient();
    throw new ApiError(500, 'Failed to create session');
  }
  const sessionId = session.id;

  if (credentialIdToBump) {
    prisma.credential.update({ where: { id: credentialIdToBump }, data: { lastUsedAt: new Date() } }).catch(() => {});
  }

  const fileTransfer = await target.resolveFileTransfer(orgId, sessionMeta);
  const label = sessionMeta.label || `${sessionMeta.targetUser}@${sessionMeta.targetHost}`;

  hub.create({
    kind: 'files',
    id: sessionId,
    orgId,
    userId,
    client,
    stream: null,
    rows: 0,
    cols: 0,
    recordingWriter: null,
    meta: {
      targetHost: sessionMeta.targetHost,
      targetPort: sessionMeta.targetPort,
      targetUser: sessionMeta.targetUser,
      authMethod: sessionMeta.authMethod,
      serverId: sessionMeta.serverId || null,
      accessRequestId: sessionMeta.accessRequestId || null,
      // The principal asked for (certificate mode) — the reuse key.
      principal: sessionMeta.principal || null,
      server: pinServer
        ? { id: pinServer.id, displayName: pinServer.displayName, hostname: pinServer.hostname, environment: pinServer.environment }
        : null,
      label,
    },
    // No "Duplicate" for Files sessions, so no (possibly secret) connect spec.
    connectSpec: null,
    accessRequestExpiresAt: sessionMeta.accessRequestExpiresAt || null,
    accessType: sessionMeta.accessType || 'SHELL',
    idleMinutes: fileTransfer.filesIdleMinutes,
    fileTransfer,
  });

  // The SFTP channel is opened now, so a target without SFTP fails the open
  // (not the first listing) and the session never lingers unusable.
  try {
    await sftpService.openChannel(sessionId);
  } catch (err) {
    await hub.end(sessionId, 'error').catch(() => {});
    target.recordConnectOutcome(sessionMeta, { status: 'failed', error: err.message });
    throw err instanceof ApiError ? err : new ApiError(502, 'The server did not allow an SFTP channel', { code: 'SFTP_UNAVAILABLE' });
  }

  await auditLog({
    orgId,
    actorId: userId,
    action: ACTIONS.files_session.open,
    resourceType: 'Session',
    resourceId: sessionId,
    metadata: {
      serverId: sessionMeta.serverId || null,
      accessRequestId: sessionMeta.accessRequestId || null,
      authMethod: sessionMeta.authMethod,
      accessType: sessionMeta.accessType || 'SHELL',
      host: sessionMeta.targetHost,
      port: sessionMeta.targetPort,
      username: sessionMeta.targetUser,
      fileTransferMode: fileTransfer.mode,
    },
    ipAddress: ip,
    userAgent: userAgent || undefined,
  }).catch(() => {});

  target.recordConnectOutcome(sessionMeta, { status: 'connected', sessionId, hostKeyInfo });
  logger.info('filesSessionService: files session opened', { sessionId, orgId, userId, authMethod: sessionMeta.authMethod });

  const [shape] = await sftpService.decorateSessions(orgId, [hub.getPublic(sessionId, { userId, orgId }, { kind: 'files' })]);
  return { ...shape, reused: false };
}

/** The caller's open Files sessions, newest first, live settings overlaid. */
export async function list({ userId, orgId }) {
  return sftpService.decorateSessions(orgId, hub.list(userId, orgId, { kind: 'files' }));
}

/** Reset a Files session's idle timer. @returns {{ endsAt, idleEndsAt }} */
export function keepalive(sessionId, { userId, orgId }) {
  try {
    return hub.keepalive(sessionId, { userId, orgId });
  } catch (err) {
    throw mapHubError(err);
  }
}

/** Close one of the caller's Files sessions. @returns {Promise<object>} the ended Session row */
export async function close(sessionId, { userId, orgId }) {
  try {
    return await hub.closeOwned(sessionId, { userId, orgId }, { kind: 'files' });
  } catch (err) {
    throw mapHubError(err);
  }
}

export default { open, list, keepalive, close, MAX_FILES_SESSIONS_PER_USER, MAX_FILES_SESSIONS_PER_REQUEST };
