import express from 'express';
import Joi from 'joi';
import asyncHandler from '../utils/asyncHandler.js';
import ApiError from '../utils/ApiError.js';
import authenticate from '../middleware/auth.js';
import tenant from '../middleware/tenant.js';
import { requirePermission } from '../middleware/rbac.js';
import audit from '../middleware/audit.js';
import * as accessRequestService from '../services/accessRequestService.js';
import * as rdpService from '../services/rdpService.js';
import prisma from '../config/db.js';
import logger from '../utils/logger.js';

const router = express.Router();

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

const validate = (schema) => (req, res, next) => {
  const { error, value } = schema.validate(req.body, { abortEarly: false, stripUnknown: true });
  if (error) return next(new ApiError(400, error.details.map((d) => d.message).join(', ')));
  req.body = value;
  next();
};

const validateQuery = (schema) => (req, res, next) => {
  const { error, value } = schema.validate(req.query, { abortEarly: false, stripUnknown: true });
  if (error) return next(new ApiError(400, error.details.map((d) => d.message).join(', ')));
  req.query = value;
  next();
};

// ---------------------------------------------------------------------------
// Joi schemas
// ---------------------------------------------------------------------------

const submitSchema = Joi.object({
  serverId: Joi.string().required(),
  reason: Joi.string().min(10).required(),
  requestedDuration: Joi.number().integer().min(60).max(86400 * 7).required(),
  // The principal is validated per-protocol:
  //   • SSH → POSIX-ish Linux username (must match a local account on the
  //     target host or sshd cert auth refuses the connection).
  //   • RDP → a Windows/RDP account, which is case-insensitive and may be a
  //     plain name ("Administrator"), a down-level domain account
  //     ("CORP\\Administrator"), or a UPN ("admin@corp.local").
  // Optional in both cases — when omitted, the service auto-resolves the
  // principal (JIT principal for SSH, the server's rdpUsername for RDP).
  requestedPrincipal: Joi.when('protocol', {
    is: 'RDP',
    then: Joi.string()
      .pattern(/^[A-Za-z0-9._@\\ -]{1,104}$/)
      .optional()
      .allow('', null)
      .messages({
        'string.pattern.base':
          'requestedPrincipal (RDP account) may contain letters, digits, and the characters . _ - @ \\ and spaces (1-104 chars).',
      }),
    otherwise: Joi.string()
      .pattern(/^[a-z_][a-z0-9_-]{0,31}$/)
      .optional()
      .allow('', null)
      .messages({
        'string.pattern.base':
          'requestedPrincipal must be a valid Linux username: lowercase letters, digits, underscore, or hyphen (1-32 chars, must start with a letter or underscore).',
      }),
  }),
  // Accept any case — the Server model's ServerProtocol enum stores 'ssh'/'rdp'
  // lowercase, but the AccessRequest Protocol enum stores uppercase. Normalize
  // so the callers don't have to care about the difference.
  protocol: Joi.string()
    .custom((value, helpers) => {
      if (value == null) return 'SSH';
      const v = String(value).toUpperCase();
      if (v === 'SSH' || v === 'RDP') return v;
      return helpers.error('any.only');
    })
    .default('SSH')
    .messages({
      'any.only': 'protocol must be one of: SSH, RDP',
    }),
  // "I need to upload files" (2.2.0) — only widens the Files panel when the
  // matched policy is UPLOAD_ON_REQUEST; see services/fileTransferRules.js.
  fileUploadRequested: Joi.boolean().default(false),
  // "Files only" (2.2.0): SFTP and nothing else — the certificate carries
  // force-command=internal-sftp. A policy with filesOnly forces it.
  accessType: Joi.string().valid('SHELL', 'FILES_ONLY').default('SHELL'),
});

const listQuerySchema = Joi.object({
  tab: Joi.string().valid('mine', 'to-review', 'all').default('mine'),
  status: Joi.string().valid('PENDING', 'APPROVED', 'DENIED', 'EXPIRED', 'REVOKED'),
  serverId: Joi.string(),
  requesterId: Joi.string(),
  reviewerId: Joi.string(),
  customerId: Joi.string(),
  protocol: Joi.string().valid('SSH', 'RDP'),
  environment: Joi.string().valid('demo', 'dev', 'staging', 'prod'),
  search: Joi.string().trim().max(200).allow(''),
  // Whitelisted — anything else is rejected here, before the service ever
  // sees it (accessRequestService.list's buildOrderBy mirrors this list).
  sortBy: Joi.string().valid('createdAt', 'status', 'requestedDuration', 'server').default('createdAt'),
  sortDir: Joi.string().valid('asc', 'desc').default('desc'),
  startDate: Joi.date().iso(),
  endDate: Joi.date().iso(),
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
});

const reviewSchema = Joi.object({
  decision: Joi.string().valid('approve', 'deny').required(),
  approvedDuration: Joi.when('decision', {
    is: 'approve',
    then: Joi.number().integer().min(60).max(86400 * 7),
    otherwise: Joi.forbidden(),
  }),
  deniedReason: Joi.when('decision', {
    is: 'deny',
    then: Joi.string().min(5).required(),
    otherwise: Joi.string().min(5),
  }),
  // false = "Approve without upload". Ignored unless upload was requested
  // under an UPLOAD_ON_REQUEST policy.
  allowUpload: Joi.when('decision', {
    is: 'approve',
    then: Joi.boolean(),
    otherwise: Joi.any().strip(),
  }),
});

const revokeSchema = Joi.object({
  reason: Joi.string().min(1),
});

// ---------------------------------------------------------------------------
// All routes require JWT auth + tenant extraction
// ---------------------------------------------------------------------------

router.use(authenticate, tenant);

// ---------------------------------------------------------------------------
// POST /api/access-requests — any authenticated user
// ---------------------------------------------------------------------------

router.post(
  '/',
  audit('access_request.submit', 'AccessRequest'),
  validate(submitSchema),
  asyncHandler(async (req, res) => {
    const accessRequest = await accessRequestService.submit({
      orgId: req.orgId,
      requesterId: req.user.userId,
      serverId: req.body.serverId,
      reason: req.body.reason,
      requestedDuration: req.body.requestedDuration,
      requestedPrincipal: req.body.requestedPrincipal,
      protocol: req.body.protocol,
      fileUploadRequested: req.body.fileUploadRequested,
      accessType: req.body.accessType,
      callerRole: req.user.role,
      callerPermissions: req.user.permissions,
      scope: req.scope,
    });
    res.status(201).json({ success: true, data: { accessRequest } });
  })
);

// ---------------------------------------------------------------------------
// GET /api/access-requests — any authenticated user
// tab='all' requires access_requests.view_all; enforced by the service
// ---------------------------------------------------------------------------

router.get(
  '/',
  validateQuery(listQuerySchema),
  asyncHandler(async (req, res) => {
    const result = await accessRequestService.list({
      orgId: req.orgId,
      userId: req.user.userId,
      permissions: req.user.permissions,
      tab: req.query.tab,
      status: req.query.status,
      serverId: req.query.serverId,
      requesterId: req.query.requesterId,
      reviewerId: req.query.reviewerId,
      customerId: req.query.customerId,
      protocol: req.query.protocol,
      environment: req.query.environment,
      search: req.query.search,
      sortBy: req.query.sortBy,
      sortDir: req.query.sortDir,
      startDate: req.query.startDate,
      endDate: req.query.endDate,
      page: req.query.page,
      limit: req.query.limit,
      scope: req.scope,
    });
    res.json({ success: true, data: result, meta: { page: result.page, limit: result.limit, total: result.total } });
  })
);

// ---------------------------------------------------------------------------
// GET /api/access-requests/by-server/:serverId/active — any authenticated user
//
// Returns the most recent APPROVED, non-expired access request for the
// calling user on a given server. Returns { accessRequest: null } when none
// exists. Used by the Quick Connect button on the Servers list page.
//
// MUST be registered before /:id to prevent Express matching 'by-server'
// as an :id parameter.
// ---------------------------------------------------------------------------

router.get(
  '/by-server/:serverId/active',
  asyncHandler(async (req, res) => {
    const ar = await accessRequestService.getActiveByServerForUser(
      req.orgId, // tenant scope — Task 15R-D fix
      req.user.userId,
      req.params.serverId,
    );
    res.json({ success: true, data: { accessRequest: ar } });
  })
);

// ---------------------------------------------------------------------------
// GET /api/access-requests/intent?serverId=...
// MUST be registered BEFORE /:id so Express doesn't match "intent" as an id.
// ---------------------------------------------------------------------------

router.get(
  '/intent',
  asyncHandler(async (req, res) => {
    const serverId = req.query.serverId;
    if (!serverId) throw new ApiError(400, 'serverId query parameter is required');

    const intent = await accessRequestService.getAccessIntent({
      orgId: req.orgId,
      userId: req.user.userId,
      permissions: req.user.permissions,
      serverId,
      scope: req.scope,
    });
    res.json({ success: true, data: intent });
  })
);

// ---------------------------------------------------------------------------
// GET /api/access-requests/intents?serverIds=a,b,c — bulk sibling of /intent
// MUST be registered BEFORE /:id. Max 50 ids to bound query cost.
// ---------------------------------------------------------------------------

router.get(
  '/intents',
  asyncHandler(async (req, res) => {
    const raw = typeof req.query.serverIds === 'string' ? req.query.serverIds : '';
    const serverIds = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (serverIds.length === 0) throw new ApiError(400, 'serverIds query parameter is required (comma-separated)');
    if (serverIds.length > 50) throw new ApiError(400, 'serverIds accepts at most 50 ids per request');

    const intents = await accessRequestService.getAccessIntentsBulk({
      orgId: req.orgId,
      userId: req.user.userId,
      serverIds,
      scope: req.scope,
    });
    res.json({ success: true, data: { intents } });
  })
);

// ---------------------------------------------------------------------------
// Break-glass — step-up-verified emergency access.
// Registered before /:id/* routes to avoid the "break-glass" path being
// interpreted as an id lookup.
// ---------------------------------------------------------------------------

const startBreakGlassSchema = Joi.object({
  serverId: Joi.string().required(),
  reason: Joi.string().min(20).max(1000).required(),
  // No hardcoded upper bound here — the true ceiling is the matched
  // isBreakGlass policy's maxSessionDuration, enforced in the service.
  durationSeconds: Joi.number().integer().min(300).max(24 * 3600),
  method: Joi.string().valid('totp', 'email'),
});

// POST /api/access-requests/break-glass/start — step 1: validate + issue a
// step-up verification challenge. Grants nothing by itself.
router.post(
  '/break-glass/start',
  requirePermission('access.break_glass'),
  validate(startBreakGlassSchema),
  asyncHandler(async (req, res) => {
    const challenge = await accessRequestService.startBreakGlass({
      orgId: req.orgId,
      invokerId: req.user.userId,
      invokerPermissions: req.user.permissions,
      serverId: req.body.serverId,
      reason: req.body.reason,
      durationSeconds: req.body.durationSeconds,
      method: req.body.method,
      scope: req.scope,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    res.status(201).json({ success: true, data: challenge });
  })
);

const verifyBreakGlassSchema = Joi.object({
  challengeId: Joi.string().required(),
  code: Joi.string().required(),
});

// POST /api/access-requests/break-glass/verify — step 2: burn the challenge
// against the code and, on success, create the pre-approved AccessRequest.
router.post(
  '/break-glass/verify',
  requirePermission('access.break_glass'),
  validate(verifyBreakGlassSchema),
  asyncHandler(async (req, res) => {
    const ar = await accessRequestService.verifyBreakGlass({
      orgId: req.orgId,
      invokerId: req.user.userId,
      invokerPermissions: req.user.permissions,
      challengeId: req.body.challengeId,
      code: req.body.code,
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    res.status(201).json({ success: true, data: ar });
  })
);

// POST /api/access-requests/break-glass — RETIRED. Always refuses: kept only
// so a stray caller gets a loud, actionable 410 instead of silently
// bypassing step-up verification. Use /break-glass/start + /break-glass/verify.
const breakGlassSchema = Joi.object({
  serverId: Joi.string().required(),
  reason: Joi.string().min(20).max(1000).required(),
  durationSeconds: Joi.number().integer().min(300).max(3600),
}).unknown(true);

router.post(
  '/break-glass',
  requirePermission('access.break_glass'),
  validate(breakGlassSchema),
  asyncHandler(async () => {
    await accessRequestService.createBreakGlass();
  })
);

// ---------------------------------------------------------------------------
// GET /api/access-requests/:id — requester, reviewer, or admin+
// Access control enforced in service via callerId/callerRole
// ---------------------------------------------------------------------------

router.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const accessRequest = await accessRequestService.getById({
      requestId: req.params.id,
      orgId: req.orgId,
      callerId: req.user.userId,
      callerPermissions: req.user.permissions,
      scope: req.scope,
    });
    res.json({ success: true, data: { accessRequest } });
  })
);

// ---------------------------------------------------------------------------
// PATCH /api/access-requests/:id/review — reviewer only (service enforces)
// ---------------------------------------------------------------------------

router.patch(
  '/:id/review',
  audit('access_request.review', 'AccessRequest'),
  validate(reviewSchema),
  asyncHandler(async (req, res) => {
    const accessRequest = await accessRequestService.review({
      requestId: req.params.id,
      reviewerId: req.user.userId,
      decision: req.body.decision,
      approvedDuration: req.body.approvedDuration,
      deniedReason: req.body.deniedReason,
      // The web review UI makes the choice explicitly (two buttons); this
      // route keeps the contract's default, omitted = upload as requested.
      // Every other approval path (email link, chat) defaults to no upload.
      allowUpload: req.body.allowUpload !== false,
    });
    res.json({ success: true, data: { accessRequest } });
  })
);

// ---------------------------------------------------------------------------
// POST /api/access-requests/:id/revoke — admin+ OR reviewer (service enforces)
// ---------------------------------------------------------------------------

router.post(
  '/:id/revoke',
  audit('access_request.revoke', 'AccessRequest'),
  validate(revokeSchema),
  asyncHandler(async (req, res) => {
    const accessRequest = await accessRequestService.revoke({
      requestId: req.params.id,
      orgId: req.orgId,
      callerId: req.user.userId,
      callerPermissions: req.user.permissions,
      reason: req.body.reason,
    });
    res.json({ success: true, data: { accessRequest } });
  })
);

// ---------------------------------------------------------------------------
// POST /api/access-requests/:id/ssh-credentials — requester only
//
// SECURITY: This endpoint returns an ephemeral Ed25519 private key.
// The private key crosses the wire exactly once here and is NEVER stored
// server-side. Callers must set Cache-Control: no-store on their end;
// we enforce it here via response headers.
// ---------------------------------------------------------------------------

router.post(
  '/:id/ssh-credentials',
  audit('access_request.ssh_credentials', 'AccessRequest'),
  asyncHandler(async (req, res) => {
    // WARNING: private key is included in the response — it must not be cached
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');

    // Phase 21A — gate SSH key download behind policy.allowKeyDownload.
    // Web-terminal sessions bypass this route entirely (they hit the
    // WebSocket proxy directly), so we only restrict out-of-band key
    // downloads here. Default is deny — any ALLOW policy with the flag
    // set opens it up.
    const ar = await prisma.accessRequest.findFirst({
      where: { id: req.params.id, orgId: req.orgId },
      include: {
        requester: { select: { id: true, role: true } },
        server: { select: { authMode: true } },
      },
    });
    if (!ar) throw new ApiError(404, 'Access request not found');
    if (ar.requesterId !== req.user.userId) {
      throw new ApiError(403, 'Only the requester may download credentials');
    }
    // An RDP grant never becomes an SSH key (403 WRONG_PROTOCOL).
    accessRequestService.assertSshProtocol(ar);

    // Credential-mode (Keystore) servers never expose their stored secret —
    // there is no ephemeral cert to hand out. Refuse with a plain 403 so
    // clients (including the TUI) fall back to the web terminal, exactly as
    // they already do for policy-disabled key download.
    if (ar.server?.authMode === 'credential') {
      throw new ApiError(
        403,
        'This server uses a stored identity — SSH key download is not available. Use the web terminal instead.'
      );
    }

    // Files only without upload: a downloaded key would give read-write
    // SFTP, so it stays on the Files page (403 FILES_ONLY_READ_ONLY). A
    // policy made files-only since approval counts (narrowed here first).
    let accessTypeChecked = false;
    if (ar.status === 'APPROVED') {
      const accessType = await accessRequestService.effectiveAccessType(ar);
      accessRequestService.assertKeyDownloadMatchesMode(ar, accessType);
      accessTypeChecked = true;
    }

    // Find any ALLOW policy in the org that permits key download.
    const allowed = await prisma.accessPolicy.findFirst({
      where: {
        orgId: req.orgId,
        isActive: true,
        effect: 'ALLOW',
        allowKeyDownload: true,
      },
      select: { id: true },
    });
    if (!allowed && !ar.breakGlass) {
      logger.warn('accessRequests: key download denied by policy', {
        accessRequestId: ar.id,
        userId: req.user.userId,
      });
      throw new ApiError(
        403,
        'Key download is disabled by policy. Use the web terminal instead, or ask an admin to enable "Allow SSH key download" on a matching policy.'
      );
    }

    const credentials = await accessRequestService.generateSshCredentials({
      requestId: req.params.id,
      callerId: req.user.userId,
      accessTypeChecked,
    });

    // High-severity audit event distinct from the generic access_request.ssh_credentials
    try {
      const auditService = await import('../services/auditService.js');
      await auditService.default.create
        ? auditService.default.create({
            orgId: req.orgId,
            actorId: req.user.userId,
            action: 'certificate.key_downloaded',
            targetType: 'AccessRequest',
            targetId: ar.id,
            metadata: { severity: 'HIGH' },
          })
        : null;
    } catch (err) {
      logger.warn('accessRequests: failed to write KEY_DOWNLOADED audit', { error: err.message });
    }

    res.json({ success: true, data: { credentials } });
  })
);

// ---------------------------------------------------------------------------
// POST /api/access-requests/:id/rdp-credentials — requester only
// ---------------------------------------------------------------------------

router.post(
  '/:id/rdp-credentials',
  audit('access_request.rdp_credentials', 'AccessRequest'),
  asyncHandler(async (req, res) => {
    const rdpFile = await accessRequestService.generateRdpFile({
      requestId: req.params.id,
      callerId: req.user.userId,
      scope: req.scope,
    });
    res.json({ success: true, data: rdpFile });
  })
);

// ---------------------------------------------------------------------------
// POST /api/access-requests/:id/rdp-token — requester only
//
// Returns a short-lived gateway JWT (5 min) that the frontend passes as
// ?token= on the WebSocket RDP connection.
// ---------------------------------------------------------------------------

router.post(
  '/:id/rdp-token',
  audit('access_request.rdp_token', 'AccessRequest'),
  asyncHandler(async (req, res) => {
    const id = req.params.id;

    // Verify caller is the requester and request is accessible
    const accessRequest = await accessRequestService.getById({
      requestId: id,
      orgId: req.orgId,
      callerId: req.user.userId,
      callerPermissions: req.user.permissions,
    });

    if (accessRequest.requesterId !== req.user.userId) {
      throw new ApiError(403, 'Only the requester may obtain an RDP gateway token');
    }

    const { gatewayToken } = await rdpService.createConnectionForRequest(id, req.scope);

    // Gateway token TTL is 5 minutes; compute an approximate expiresAt
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    res.json({ success: true, data: { token: gatewayToken, expiresAt } });
  })
);

// ---------------------------------------------------------------------------
// POST /api/access-requests/:id/connect — requester only
//
// Hands back the URL of the page that will open the session, for a client
// that cannot render one itself. The TUI uses it as a fallback when policy
// forbids downloading a key (see tui/internal/api/client.go StartWebTerminal).
//
// It does NOT open a session, and it is not a stub for something that should:
// the browser establishes the WebSocket itself, and the credential it needs
// is minted at that point — an SSH ticket from POST /api/terminal/ticket, or
// an RDP connection token from POST /api/access-requests/:id/rdp-token. Both
// are short-lived and are deliberately not issued here, where they would
// outlive the click that asked for them. Two `TODO(phase-8)` markers used to
// say this endpoint was unfinished; it was finished, just described wrongly.
// ---------------------------------------------------------------------------

router.post(
  '/:id/connect',
  // This records an intent to connect, which is exactly the sort of thing the
  // audit log is for. It had no audit middleware while every neighbouring
  // route did.
  audit('access_request.connect', 'AccessRequest'),
  asyncHandler(async (req, res) => {
    const id = req.params.id;

    // Verify caller is the requester and request is accessible (delegate to getById)
    const accessRequest = await accessRequestService.getById({
      requestId: id,
      orgId: req.orgId,
      callerId: req.user.userId,
      callerPermissions: req.user.permissions,
    });

    if (accessRequest.requesterId !== req.user.userId) {
      throw new ApiError(403, 'Only the requester may start a web terminal session');
    }
    if (accessRequest.status !== 'APPROVED') {
      throw new ApiError(409, `Access request is not approved (status: ${accessRequest.status})`);
    }
    // Checked here as well as at the point the session is actually opened.
    // Handing back a URL for access that has already run out sends the user
    // to a page whose only job is to fail.
    if (!accessRequest.expiresAt || new Date(accessRequest.expiresAt) <= new Date()) {
      throw new ApiError(410, 'Access request has expired');
    }

    // Both protocols land on the same page; it reads the request and mounts
    // either the xterm view or the Guacamole client. `protocol` is returned
    // so a client that wants to size a window, or refuse RDP outright, does
    // not have to fetch the request again to find out which it is.
    //
    // The REQUEST's protocol, not the server's. They are different enums —
    // AccessRequest.protocol is `Protocol` (SSH | RDP), Server.protocol is
    // `ServerProtocol` (ssh | rdp | both) — and on a `both` server only the
    // request says which of the two was asked for. rdpService and
    // pages/Terminal.jsx read it the same way.
    res.json({
      success: true,
      data: {
        url: `/terminal?requestId=${id}`,
        protocol: accessRequest.protocol === 'RDP' ? 'RDP' : 'SSH',
        expiresAt: accessRequest.expiresAt,
      },
    });
  })
);

export default router;
