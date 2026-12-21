import express from 'express';
import Joi from 'joi';
import asyncHandler from '../utils/asyncHandler.js';
import ApiError from '../utils/ApiError.js';
import authenticate from '../middleware/auth.js';
import tenant from '../middleware/tenant.js';
import { requirePermission } from '../middleware/rbac.js';
import audit from '../middleware/audit.js';
import * as orgService from '../services/orgService.js';

const router = express.Router();

const validate = (schema) => (req, res, next) => {
  const { error, value } = schema.validate(req.body, { abortEarly: false, stripUnknown: true });
  if (error) return next(new ApiError(400, error.details.map((d) => d.message).join(', ')));
  req.body = value;
  next();
};

// Joi schema for PUT /api/org
// At least one field must be present; slug and id are never allowed.
const updateOrgSchema = Joi.object({
  name: Joi.string().min(1).max(255),
  domain: Joi.string().hostname().allow(null, ''),
  logoUrl: Joi.string().uri().allow(null, ''),
}).min(1);

router.use(authenticate, tenant);

// GET /api/org — any authenticated user
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const organization = await orgService.getOrg(req.orgId);
    res.json({ success: true, data: { organization } });
  })
);

// PUT /api/org — org.update (name, domain, logo only)
router.put(
  '/',
  requirePermission('org.update'),
  audit('org.update', 'Organization'),
  validate(updateOrgSchema),
  asyncHandler(async (req, res) => {
    const organization = await orgService.updateOrg(req.orgId, req.body);
    res.json({ success: true, data: { organization } });
  })
);

// Joi schema for PUT /api/org/access-settings
// prodBypassEnabled: org-wide switch for access.prod_bypass.
// prodApprovalBypassMinRole: legacy spelling, still accepted.
const updateAccessSettingsSchema = Joi.object({
  prodBypassEnabled: Joi.boolean(),
  prodApprovalBypassMinRole: Joi.string().valid('admin', 'super_admin', 'none'),
  // Personal vault switch (docs/personal-vault.md).
  personalVaultEnabled: Joi.boolean(),
  // Require single sign-on (docs/auth-hardening.md): refuse password sign-in
  // for everyone except roles holding settings.sso.
  ssoRequired: Joi.boolean(),
}).or('prodBypassEnabled', 'prodApprovalBypassMinRole', 'personalVaultEnabled', 'ssoRequired');

// GET /api/org/access-settings — org.access_settings
router.get(
  '/access-settings',
  requirePermission('org.access_settings'),
  asyncHandler(async (req, res) => {
    const settings = await orgService.getAccessSettings(req.orgId);
    res.json({ success: true, data: settings });
  })
);

// PUT /api/org/access-settings — org.access_settings
router.put(
  '/access-settings',
  requirePermission('org.access_settings'),
  audit('org.access_settings.update', 'Organization'),
  validate(updateAccessSettingsSchema),
  asyncHandler(async (req, res) => {
    const settings = await orgService.updateAccessSettings(req.orgId, req.body);
    res.json({ success: true, data: settings });
  })
);

// Joi schema for PUT /api/org/file-transfer-settings — any subset of the
// settings object (docs/plans/2.2.0-file-transfer-contract.md section 1).
// chunkBytes outside 1-90 MiB is clamped by the service rather than refused,
// so a client that rounds differently still gets a usable value.
const updateFileTransferSettingsSchema = Joi.object({
  enabled: Joi.boolean(),
  maxBytes: Joi.number().integer().min(1),
  chunkBytes: Joi.number().integer().min(1),
  defaultMode: Joi.string().valid(...orgService.FILE_TRANSFER_SETTING_MODES),
  quickConnectMode: Joi.string().valid(...orgService.FILE_TRANSFER_SETTING_MODES),
  zipMaxFiles: Joi.number().integer().min(1).max(10_000_000),
  // Clamped to 5-480 by the service, like chunkBytes.
  filesIdleMinutes: Joi.number().integer().min(1).max(100_000),
}).min(1);

// GET /api/org/file-transfer-settings — any authenticated user: the Files
// panel and the request form need the limits and modes, none of it is secret.
router.get(
  '/file-transfer-settings',
  asyncHandler(async (req, res) => {
    const settings = await orgService.getFileTransferSettings(req.orgId);
    res.json({ success: true, data: settings });
  })
);

// PUT /api/org/file-transfer-settings — same permission as access-settings:
// both decide what an approved session is allowed to do.
router.put(
  '/file-transfer-settings',
  requirePermission('org.access_settings'),
  audit('org.file_transfer_settings.update', 'Organization'),
  validate(updateFileTransferSettingsSchema),
  asyncHandler(async (req, res) => {
    const settings = await orgService.updateFileTransferSettings(req.orgId, req.body);
    res.json({ success: true, data: settings });
  })
);

export default router;
