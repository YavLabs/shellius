/**
 * routes/files.js
 *
 * Files page sessions (2.2.0, docs/plans/2.2.0-files-page.md "Contract
 * additions › Files sessions"):
 *
 *   POST   /api/files/sessions                 { requestId, principal? } | { ticket } → 201 { session }
 *                                              (200 { session, reused: true } when the caller already has
 *                                              one open for the same request + principal; 429
 *                                              TOO_MANY_SESSIONS past 10 per user / 2 per request)
 *   GET    /api/files/sessions                 → { sessions }   (caller's, kind files)
 *   POST   /api/files/sessions/:id/keepalive   → { endsAt, idleEndsAt }
 *   DELETE /api/files/sessions/:id             → { session }
 *
 * File operations on a Files session are the existing
 * /api/terminal/sessions/:id/files… routes and /api/file-download.
 *
 * Who may open one is decided exactly as for a terminal connect (an approved,
 * unexpired access request of the caller's own on an in-scope server, or a
 * Quick Connect ticket minted under quick_connect.use) — see
 * services/connectionTarget.js. Ownership of an open session is enforced in
 * terminalHub (a foreign or terminal session id is 404/403). API tokens can
 * never use any of it (FORBIDDEN_PREFIXES + denyApiTokens here).
 */

import express from 'express';
import Joi from 'joi';

import asyncHandler from '../utils/asyncHandler.js';
import ApiError from '../utils/ApiError.js';
import authenticate from '../middleware/auth.js';
import { denyApiTokens } from '../middleware/apiTokenAuth.js';
import tenant from '../middleware/tenant.js';
import { userRateLimiter } from '../middleware/rateLimiter.js';
import * as filesSessionService from '../services/filesSessionService.js';

const router = express.Router();

router.use(authenticate, denyApiTokens, tenant);

// Opening a session issues a certificate / uses a stored identity and opens
// an SSH connection: same budget as the terminal's ws-ticket.
const openLimiter = userRateLimiter({ keyPrefix: 'rl:files-open', windowSeconds: 60, max: 30 });
// The page sends one keep-alive every few minutes per open server.
const keepaliveLimiter = userRateLimiter({ keyPrefix: 'rl:files-keepalive', windowSeconds: 60, max: 120 });
const closeLimiter = userRateLimiter({ keyPrefix: 'rl:files-close', windowSeconds: 60, max: 120 });

// Exactly one of requestId (optionally with principal) or ticket.
const openSchema = Joi.object({
  requestId: Joi.string().max(128),
  // Same login-name rule generateSshCredentials applies, checked up front.
  principal: Joi.string()
    .pattern(/^[a-z_][a-z0-9_-]{0,31}$/)
    .allow('', null)
    .messages({ 'string.pattern.base': 'principal must be a valid login name (lowercase letters, digits, _ and -)' }),
  ticket: Joi.string().max(512),
})
  .xor('requestId', 'ticket')
  .oxor('ticket', 'principal');

function owner(req) {
  return { userId: req.user.userId, orgId: req.orgId };
}

router.post(
  '/sessions',
  openLimiter,
  asyncHandler(async (req, res) => {
    const { error, value } = openSchema.validate(req.body, { abortEarly: false, stripUnknown: true });
    if (error) throw new ApiError(400, error.details.map((d) => d.message).join(', '), { code: 'VALIDATION_ERROR' });

    const session = await filesSessionService.open({
      user: req.user,
      orgId: req.orgId,
      scope: req.scope,
      requestId: value.requestId,
      principal: value.principal || undefined,
      ticket: value.ticket,
      ip: req.ip || null,
      userAgent: req.headers['user-agent'] || null,
    });
    // 200 + reused:true when the caller's open session for the same request
    // and principal was handed back instead of opening a new one.
    res.status(session.reused ? 200 : 201).json({ success: true, data: { session, reused: !!session.reused } });
  })
);

router.get(
  '/sessions',
  asyncHandler(async (req, res) => {
    const sessions = await filesSessionService.list(owner(req));
    res.json({ success: true, data: { sessions } });
  })
);

router.post(
  '/sessions/:id/keepalive',
  keepaliveLimiter,
  asyncHandler(async (req, res) => {
    res.json({ success: true, data: filesSessionService.keepalive(req.params.id, owner(req)) });
  })
);

// Audited by the hub as files_session.close (with the reason), like every
// other way a Files session ends.
router.delete(
  '/sessions/:id',
  closeLimiter,
  asyncHandler(async (req, res) => {
    const session = await filesSessionService.close(req.params.id, owner(req));
    res.json({ success: true, data: { session } });
  })
);

export default router;
