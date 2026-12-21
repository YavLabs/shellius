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

/**
 * Open a Files session for the caller.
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
export async function open({ user, orgId, scope, requestId, principal, ticket, ip = null, userAgent = null }) {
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
  return shape;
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

export default { open, list, keepalive, close };
