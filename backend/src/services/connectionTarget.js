/**
 * connectionTarget.js
 *
 * Everything that decides WHETHER and HOW a user may open an SSH connection
 * to a target, shared by the web terminal (terminalService, WebSocket) and
 * Files sessions (filesSessionService, REST) so the two cannot drift apart
 * (docs/plans/2.2.0-files-page.md, "Files sessions"):
 *
 *   - liveness of the caller (status, sessionsValidFrom) and their current
 *     permissions + customer scope, re-derived from the DB;
 *   - access request path: requester only, APPROVED, unexpired, server in
 *     the caller's customer scope, files-only refusal for terminals;
 *   - credential-mode (Keystore) servers → the server's stored identity;
 *     certificate-mode servers → a per-connection ephemeral key + CA cert
 *     (with the optional principal override checks of
 *     generateSshCredentials, and force-command=internal-sftp for FILES_ONLY);
 *   - Quick Connect ticket consumption (single use) and the saved-server
 *     match used for host-key pinning;
 *   - host-key verification / TOFU pinning against the matched Server row.
 *
 * Failures are ConnectError, carrying both a WebSocket close code (what the
 * terminal path has always sent) and an HTTP status + error code for REST.
 */

import prisma from '../config/db.js';
import logger from '../utils/logger.js';
import ApiError from '../utils/ApiError.js';
import * as accessRequestService from './accessRequestService.js';
import * as sshConnect from './sshConnect.js';
import * as quickConnectService from './quickConnectService.js';
import { getFileTransferSettings } from './orgService.js';
import { modeForAccessRequest, modeFromSetting, FILES_ONLY_MESSAGE } from './fileTransferRules.js';
import { permissionsForUser } from './roleService.js';
import { resolveScope, isUnscoped } from '../lib/scope.js';

export class ConnectError extends Error {
  /**
   * @param {string} message
   * @param {object} opts
   * @param {number} opts.wsCode     - WebSocket close code for the terminal path
   * @param {number} opts.httpStatus - HTTP status for REST callers
   * @param {string} [opts.code]     - error.code for REST callers
   */
  constructor(message, { wsCode, httpStatus, code } = {}) {
    super(message);
    this.name = 'ConnectError';
    this.wsCode = wsCode ?? 1008;
    this.httpStatus = httpStatus ?? 400;
    this.code = code || null;
  }

  toApiError() {
    return new ApiError(this.httpStatus, this.message, this.code ? { code: this.code } : {});
  }
}

const fail = (message, wsCode, httpStatus, code) => new ConnectError(message, { wsCode, httpStatus, code });

/**
 * Scope check that returns a boolean (a socket upgrade can't throw an
 * ApiError at the client the way an HTTP route can).
 */
export function inScopeServer(scope, server) {
  if (isUnscoped(scope)) return true;
  return !!server && scope.customerIds.includes(server.customerId);
}

/**
 * Re-load the caller from the DB with the same liveness checks as
 * middleware/auth.js: a revoked/suspended/deleted user, or credentials
 * minted before the last "sign out everywhere", get nothing.
 *
 * @param {object} p
 * @param {string} p.userId
 * @param {string} p.orgId
 * @param {number} [p.issuedAt] - ms timestamp the ticket/token was minted
 * @returns {Promise<{ user: object, role: string, permissions: Set<string>, scope: object }>}
 */
export async function loadLiveCaller({ userId, orgId, issuedAt }) {
  const user = await prisma.user.findFirst({
    where: { id: userId, orgId },
    include: { assignedRole: { select: { id: true, key: true, isSystem: true, baseRole: true, permissions: true } } },
  });
  if (!user || user.status !== 'active') {
    throw fail('Session has been revoked', 4401, 401, 'SESSION_REVOKED');
  }
  if (user.sessionsValidFrom && typeof issuedAt === 'number' && issuedAt < user.sessionsValidFrom.getTime()) {
    throw fail('Session has been revoked', 4401, 401, 'SESSION_REVOKED');
  }
  // Customer scope, resolved the same way middleware/auth.js does for HTTP —
  // a WebSocket upgrade never passes through Express middleware, and scope
  // may have been narrowed since the ticket was minted.
  const scope = await resolveScope(user);
  return { user, role: user.role, permissions: new Set(permissionsForUser(user)), scope };
}

/**
 * Resolve a connection target into everything needed to open it.
 *
 * @param {object} p
 * @param {'terminal'|'files'} p.purpose - terminals refuse FILES_ONLY requests
 * @param {string} p.userId
 * @param {string} p.orgId
 * @param {string} p.role
 * @param {Set<string>} p.permissions
 * @param {object} p.scope
 * @param {string} [p.requestId]  - access request path
 * @param {string} [p.principal]  - principal override (certificate mode)
 * @param {string} [p.ticket]     - Quick Connect ticket (single use, consumed here)
 * @returns {Promise<{ connect: object, pinServer: object|null, sessionMeta: object, credentialIdToBump?: string }>}
 * @throws {ConnectError}
 */
export async function resolveTarget({ purpose = 'terminal', userId, orgId, role, permissions, scope, requestId, principal, ticket }) {
  if (ticket) return resolveQuickConnect({ userId, orgId, ticket });
  if (!requestId) throw fail('Missing requestId, ticket, or attach', 1008, 400, 'VALIDATION_ERROR');
  return resolveAccessRequest({ purpose, userId, orgId, role, permissions, scope, requestId, principalOverride: principal });
}

async function resolveQuickConnect({ userId, orgId, ticket }) {
  let connect;
  try {
    connect = await quickConnectService.consumeTicket(ticket, { userId, orgId });
  } catch (err) {
    throw fail(err.message || 'Invalid Quick Connect ticket', 1008, err.statusCode || 400, err.code || 'QUICK_CONNECT_TICKET_INVALID');
  }

  // If this host matches a saved server, link the session to it and pin/
  // verify against its host key. assertNotProdHost already refused prod
  // hosts at ticket-creation time, so any match here is guaranteed non-prod.
  // `connect.host` is the resolved IP (what we actually connect to);
  // `connect.displayHost` is the original hostname/IP the user typed —
  // match against both so a saved server keyed by hostname still links.
  const displayHost = connect.displayHost || connect.host;
  const matchedServer = await prisma.server.findFirst({
    where: {
      orgId,
      OR: [
        { ipAddress: connect.host },
        { ipAddress: displayHost },
        { hostname: { equals: displayHost, mode: 'insensitive' } },
      ],
    },
  });

  // Quick Connect history's `serverId` is a slightly stricter match than
  // the pinning lookup above (host+port, non-prod) — it's a soft link for
  // display only, not the actual Session.serverId.
  const historyServerId =
    matchedServer && matchedServer.port === connect.port && matchedServer.environment !== 'prod'
      ? matchedServer.id
      : null;

  return {
    connect,
    pinServer: matchedServer || null,
    sessionMeta: {
      orgId,
      userId,
      serverId: matchedServer?.id || null,
      accessRequestId: null,
      authMethod: 'quick_connect',
      accessType: 'SHELL',
      targetHost: displayHost,
      targetPort: connect.port,
      targetUser: connect.username,
      quickConnectAuthType: connect.authType,
      quickConnectCredentialId: connect.credentialId || null,
      quickConnectHistoryServerId: historyServerId,
      // Kept only long enough to hand to the hub (encrypted at rest there) —
      // for the "Duplicate" flow. Never logged.
      quickConnectRawAuth: connect.rawAuth,
      quickConnectExpectedHostKey: connect.expectedHostKey || null,
      personalHostId: connect.personalHostId || null,
    },
  };
}

/**
 * Every check on an access-request connect that comes before a credential is
 * used or issued: requester only, SSH, APPROVED, unexpired, files-only
 * (narrowed by the current policy) refused for terminals, server in the
 * caller's customer scope. Files sessions also run this alone before handing
 * back an already-open session for the same request (filesSessionService).
 *
 * @returns {Promise<{ accessRequest: object, fullServer: object, accessType: 'SHELL'|'FILES_ONLY' }>}
 * @throws {ConnectError}
 */
export async function checkAccessRequest({ purpose = 'terminal', userId, orgId, permissions, scope, requestId }) {
  let accessRequest;
  try {
    accessRequest = await accessRequestService.getById({ requestId, orgId, callerId: userId, callerPermissions: permissions });
  } catch (err) {
    throw fail(err.message || 'Access request not found', 1008, err.statusCode || 404, err.code || 'ACCESS_REQUEST_NOT_FOUND');
  }

  // Sessions are per user: only the person who requested (and was granted)
  // access may open a session with it. Admins/reviewers can *view* any
  // request in their org, but must not be able to use someone else's
  // approval (credential-mode servers would otherwise connect with the
  // server's Keystore identity as the admin/reviewer).
  if (accessRequest.requesterId !== userId) {
    throw fail('Only the requester can open a session with this access request', 1008, 403, 'NOT_REQUESTER');
  }
  if (accessRequest.status !== 'APPROVED') {
    throw fail(`Access request is not approved (status: ${accessRequest.status})`, 1008, 409, 'ACCESS_REQUEST_NOT_APPROVED');
  }
  // An RDP approval is not an SSH grant: it was evaluated without the SSH
  // principal allow-list, so it must never open a shell, a Files session or
  // mint a certificate (protocol=both servers would otherwise accept it).
  if ((accessRequest.protocol || 'SSH') !== 'SSH') {
    throw fail(accessRequestService.WRONG_PROTOCOL_MESSAGE, 1008, 403, 'WRONG_PROTOCOL');
  }
  if (!accessRequest.expiresAt || accessRequest.expiresAt <= new Date()) {
    throw fail('Access request has expired', 1008, 410, 'ACCESS_REQUEST_EXPIRED');
  }
  // Files only (2.2.0): never a shell. Checked before any credential is
  // issued. For Keystore servers this is the whole enforcement (their stored
  // identity can't be restricted server-side); certificate-mode targets also
  // enforce it themselves through force-command=internal-sftp. A policy made
  // files-only after approval narrows the request here too (one policy read).
  let accessType;
  try {
    accessType = await accessRequestService.effectiveAccessType(accessRequest);
  } catch (err) {
    logger.error('connectionTarget: access type check failed', { requestId, error: err.message });
    throw fail('Could not check the access policy', 1011, 503, 'POLICY_CHECK_FAILED');
  }
  if (purpose === 'terminal' && accessType === 'FILES_ONLY') {
    throw fail(FILES_ONLY_MESSAGE, 4403, 403, 'FILES_ONLY_ACCESS');
  }

  const fullServer = await prisma.server.findFirst({
    where: { id: accessRequest.serverId, orgId },
    include: { credential: { include: { sshKey: true } } },
  });
  // A server outside the caller's customer scope is indistinguishable from one
  // that does not exist — same message, same close code, even though a valid
  // access request names it.
  if (!fullServer || !inScopeServer(scope, fullServer)) {
    throw fail('Server not found', 1008, 404, 'SERVER_NOT_FOUND');
  }
  return { accessRequest, fullServer, accessType };
}

async function resolveAccessRequest({ purpose, userId, orgId, role, permissions, scope, requestId, principalOverride }) {
  const { accessRequest, fullServer, accessType } = await checkAccessRequest({ purpose, userId, orgId, permissions, scope, requestId });

  const common = {
    orgId,
    userId,
    accessRequestId: requestId,
    accessRequestExpiresAt: accessRequest.expiresAt,
    fileTransferMode: modeForAccessRequest(accessRequest),
    accessType,
  };

  // Credential-mode (Keystore) server — ssh2 with the server's identity.
  if (fullServer.authMode === 'credential') {
    let connectOpts;
    try {
      connectOpts = await sshConnect.resolveServerAuth(fullServer);
    } catch (err) {
      throw fail(err.message || 'Failed to resolve server identity', 1011, 502, 'SERVER_IDENTITY_UNAVAILABLE');
    }
    return {
      connect: connectOpts,
      pinServer: fullServer,
      credentialIdToBump: fullServer.credentialId,
      sessionMeta: {
        ...common,
        serverId: fullServer.id,
        authMethod: 'credential',
        targetHost: connectOpts.host,
        targetPort: connectOpts.port,
        targetUser: connectOpts.username,
      },
    };
  }

  // Certificate-mode server — ephemeral Ed25519 key + CA cert per connection.
  let credentials;
  try {
    credentials = await accessRequestService.generateSshCredentials({
      requestId,
      callerId: userId,
      callerRole: role,
      callerPermissions: permissions,
      principalOverride,
      accessTypeChecked: true,
    });
  } catch (err) {
    logger.error('connectionTarget: credential generation failed', { requestId, userId, error: err.message });
    throw fail('Failed to generate SSH credentials', 1011, err.statusCode && err.statusCode < 500 ? err.statusCode : 502, 'CREDENTIALS_FAILED');
  }

  // Use the IP address for the actual TCP connect — the container running the
  // backend may not resolve arbitrary hostnames.
  const connectHost = credentials.address || credentials.hostname;
  const privateKeyText = credentials.privateKey;
  // Drop the reference on the credentials object — best-effort; see
  // sshConnect.js header for why a JS string can't truly be zeroed.
  credentials.privateKey = null;

  return {
    connect: {
      host: connectHost,
      port: credentials.port,
      username: credentials.username,
      privateKey: privateKeyText,
      certificate: credentials.certificate,
    },
    pinServer: fullServer,
    sessionMeta: {
      ...common,
      serverId: accessRequest.serverId,
      certificateId: accessRequest.certificateId ?? null,
      authMethod: 'certificate',
      principal: principalOverride || null,
      targetHost: connectHost,
      targetPort: credentials.port,
      targetUser: credentials.username,
    },
  };
}

/**
 * Host-key verification / TOFU pinning after connect. A mismatch throws
 * (code HOST_KEY_MISMATCH from sshConnect); otherwise returns the status the
 * terminal reports to the client ('matched' | 'new' | 'pinned' …).
 */
export async function verifyHostKey({ connect, pinServer, hostKeyInfo }) {
  let status = connect.expectedFingerprint ? 'matched' : 'new';
  if (pinServer && hostKeyInfo) status = await sshConnect.checkAndPinHostKey(pinServer, hostKeyInfo);
  return status;
}

/**
 * Add mode-specific guidance to an ssh2 auth failure so users know what to
 * fix, without changing the underlying error for anything else.
 */
export function humanizeConnectError(err, authMethod, host) {
  const msg = err?.message || 'SSH connection failed';
  if (err?.code === 'SSH_CONNECT_FAILED' && /authentication failed/i.test(msg)) {
    if (authMethod === 'certificate') {
      return `${msg} Verify the target host has been bootstrapped with the Shellius CA and sshd was reloaded, and that the requested principal matches an existing local user.`;
    }
    if (authMethod === 'credential') {
      return `${msg} Verify the identity's username, key, and/or password for ${host}.`;
    }
    return `${msg} Verify the username, key, and/or password for ${host}.`;
  }
  return msg;
}

/**
 * My hosts (docs/personal-vault.md): connection stats + TOFU host-key pin on
 * the owner's PersonalHost row. Best-effort — never breaks a live session.
 */
export function touchPersonalHost(sessionMeta, { status, error, hostKeyInfo } = {}) {
  const { personalHostId, userId, orgId } = sessionMeta;
  if (!personalHostId) return;
  const where = { id: personalHostId, orgId, ownerId: userId };
  const data = {
    lastConnectedAt: new Date(),
    lastStatus: status,
    lastError: status === 'failed' ? (error ? String(error).slice(0, 500) : null) : null,
    ...(status === 'connected' ? { connectCount: { increment: 1 } } : {}),
  };
  prisma.personalHost.updateMany({ where, data }).catch(() => {});
  if (hostKeyInfo) {
    prisma.personalHost
      .updateMany({
        where: { ...where, hostKeyFingerprint: null },
        data: { hostKeyFingerprint: hostKeyInfo.fingerprint, hostKeyAlgorithm: hostKeyInfo.algorithm, hostKeyPinnedAt: new Date() },
      })
      .catch(() => {});
  }
}

/**
 * Connection outcome bookkeeping for Quick Connect / My hosts, shared by
 * both paths. Best effort, never throws.
 */
export function recordConnectOutcome(sessionMeta, { status, error, sessionId = null, hostKeyInfo } = {}) {
  if (sessionMeta.personalHostId) {
    touchPersonalHost(sessionMeta, { status, error, hostKeyInfo });
    return;
  }
  if (sessionMeta.authMethod !== 'quick_connect') return;
  quickConnectService
    .recordHistory({
      orgId: sessionMeta.orgId,
      userId: sessionMeta.userId,
      host: sessionMeta.targetHost,
      port: sessionMeta.targetPort,
      username: sessionMeta.targetUser,
      authType: sessionMeta.quickConnectAuthType,
      credentialId: sessionMeta.quickConnectCredentialId,
      serverId: sessionMeta.quickConnectHistoryServerId,
      sessionId,
      status,
      ...(status === 'failed' ? { error } : {}),
    })
    .catch(() => {});
}

/**
 * Files-panel mode for a new hub session (2.2.0-file-transfer-contract.md
 * section 2): the access request's effective mode, or the org's Quick Connect
 * mode. A settings read failure gives NONE — never more access than intended
 * because the DB hiccupped. Also returns the org's Files idle timeout.
 */
export async function resolveFileTransfer(orgId, sessionMeta) {
  try {
    const settings = await getFileTransferSettings(orgId);
    const mode = sessionMeta.authMethod === 'quick_connect'
      ? modeFromSetting(settings.quickConnectMode)
      : sessionMeta.fileTransferMode || 'NONE';
    return { mode, maxBytes: settings.maxBytes, chunkBytes: settings.chunkBytes, filesIdleMinutes: settings.filesIdleMinutes };
  } catch (err) {
    logger.warn('connectionTarget: file transfer settings unavailable; file transfer off for this session', {
      orgId,
      error: err.message,
    });
    return { mode: 'NONE', maxBytes: null, chunkBytes: null, filesIdleMinutes: null };
  }
}

/**
 * The hub's `connectSpec` (used by "Duplicate") from a sessionMeta. Quick
 * Connect carries raw auth material — the hub encrypts it at rest in memory;
 * everything else is just IDs.
 */
export function buildConnectSpec(sessionMeta) {
  if (sessionMeta.authMethod === 'quick_connect') {
    return {
      type: 'quick_connect',
      host: sessionMeta.targetHost,
      port: sessionMeta.targetPort,
      username: sessionMeta.targetUser,
      auth: sessionMeta.quickConnectRawAuth,
      expectedHostKey: sessionMeta.quickConnectExpectedHostKey || null,
      via: sessionMeta.personalHostId ? 'personal_host' : 'quick_connect',
      personalHostId: sessionMeta.personalHostId || null,
    };
  }
  if (sessionMeta.accessRequestId) {
    return {
      type: 'access_request',
      requestId: sessionMeta.accessRequestId,
      principal: sessionMeta.targetUser,
    };
  }
  return null;
}

/** Client address for the Session row (first X-Forwarded-For hop, else the socket). */
export function clientIpOf(req) {
  return req?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || req?.socket?.remoteAddress || null;
}

export default {
  ConnectError,
  inScopeServer,
  loadLiveCaller,
  checkAccessRequest,
  resolveTarget,
  verifyHostKey,
  humanizeConnectError,
  touchPersonalHost,
  recordConnectOutcome,
  resolveFileTransfer,
  buildConnectSpec,
  clientIpOf,
};
