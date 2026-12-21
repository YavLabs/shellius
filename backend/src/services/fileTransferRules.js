/**
 * fileTransferRules.js
 *
 * Who may do what in the web terminal's Files panel — the effective-mode
 * rules of docs/plans/2.2.0-file-transfer-contract.md section 2, in one place
 * so submit(), review(), break-glass and the hub all agree.
 *
 *   AccessPolicy.fileTransfer (FileTransferPolicy) — what a policy allows:
 *     DISABLED | DOWNLOAD_ONLY | UPLOAD_ON_REQUEST | FULL
 *   AccessRequest.fileTransferMode (FileTransferMode) — what one approved
 *   request actually got, fixed at approval time:
 *     NONE | DOWNLOAD | FULL
 *
 * The org kill switch (settings.fileTransfer.enabled) is NOT folded in here:
 * it is checked on every file call by sftpService, so flipping it off stops
 * transfers on sessions that are already open.
 */

import prisma from '../config/db.js';
import { getFileTransferSettings } from './orgService.js';

export const FILE_TRANSFER_POLICIES = ['DISABLED', 'DOWNLOAD_ONLY', 'UPLOAD_ON_REQUEST', 'FULL'];
export const FILE_TRANSFER_MODES = ['NONE', 'DOWNLOAD', 'FULL'];

/**
 * Effective mode for one approval.
 *
 * @param {string} policyMode - FileTransferPolicy of the matched policy (or the org default)
 * @param {object} opts
 * @param {boolean} [opts.uploadRequested] - the request ticked "I need to upload files"
 * @param {boolean} [opts.reviewed]        - approved by a person (review()), not auto-approved
 * @param {boolean} [opts.allowUpload]     - reviewer's choice; a reviewed approval grants
 *   upload only when this is exactly `true` (fail closed: chat, email and
 *   token-link approvals that don't say "with upload" get download only)
 * @returns {'NONE'|'DOWNLOAD'|'FULL'}
 */
export function effectiveMode(policyMode, { uploadRequested = false, reviewed = false, allowUpload } = {}) {
  switch (policyMode) {
    case 'DISABLED':
      return 'NONE';
    case 'FULL':
      return 'FULL';
    case 'UPLOAD_ON_REQUEST':
      if (!uploadRequested) return 'DOWNLOAD';
      if (reviewed && allowUpload !== true) return 'DOWNLOAD';
      return 'FULL';
    case 'DOWNLOAD_ONLY':
    default:
      // Unknown values fail closed to the 2.2.0 default rather than to FULL.
      return 'DOWNLOAD';
  }
}

/**
 * The FileTransferPolicy that governs a request: the matched policy's, or the
 * org's `defaultMode` when nothing matched (the access.bypass_policies path).
 *
 * @param {string} orgId
 * @param {object|string|null} policyOrId - an AccessPolicy row (with fileTransfer), its id, or null
 * @returns {Promise<string>} FileTransferPolicy
 */
export async function policyFileTransfer(orgId, policyOrId) {
  if (policyOrId && typeof policyOrId === 'object' && policyOrId.fileTransfer) {
    return policyOrId.fileTransfer;
  }
  if (typeof policyOrId === 'string') {
    const policy = await prisma.accessPolicy.findFirst({
      where: { id: policyOrId, orgId },
      select: { fileTransfer: true },
    });
    if (policy?.fileTransfer) return policy.fileTransfer;
  }
  const settings = await getFileTransferSettings(orgId);
  return settings.defaultMode;
}

/**
 * Hub mode for a session opened on an access request. Null means the request
 * was approved before 2.2.0 — those keep download-only, matching the
 * migration's backfill.
 */
export function modeForAccessRequest(accessRequest) {
  const m = accessRequest?.fileTransferMode;
  return FILE_TRANSFER_MODES.includes(m) ? m : 'DOWNLOAD';
}

/** Org setting (DISABLED | DOWNLOAD_ONLY | FULL) → hub mode, for Quick Connect. */
export function modeFromSetting(settingMode) {
  return effectiveMode(settingMode, { uploadRequested: false });
}

// ---------------------------------------------------------------------------
// "Files only" access (2.2.0, docs/plans/2.2.0-files-page.md)
// ---------------------------------------------------------------------------

export const ACCESS_TYPES = ['SHELL', 'FILES_ONLY'];

/** Shown wherever a shell is refused for a files-only request (web terminal, CLI). */
export const FILES_ONLY_MESSAGE = 'This access is files only — open it from Files';

/**
 * The one critical option a Shellius certificate may carry: sshd runs its
 * built-in SFTP server for every session, whatever the client asks for, so
 * native tools (sftp, scp, WinSCP) get files and nothing else. Signed with
 * no extensions (no pty, port, agent or X11 forwarding, no user rc).
 */
export const FILES_ONLY_CRITICAL_OPTIONS = Object.freeze({ 'force-command': 'internal-sftp' });

/**
 * AccessType for a new request: what the requester asked for, forced to
 * FILES_ONLY when the matched policy says so (a policy can only narrow).
 */
export function resolveAccessType(requested, { policyFilesOnly = false } = {}) {
  if (policyFilesOnly) return 'FILES_ONLY';
  return requested === 'FILES_ONLY' ? 'FILES_ONLY' : 'SHELL';
}

export const isFilesOnly = (accessRequest) => accessRequest?.accessType === 'FILES_ONLY';

export default {
  effectiveMode,
  policyFileTransfer,
  modeForAccessRequest,
  modeFromSetting,
  resolveAccessType,
  isFilesOnly,
  FILE_TRANSFER_POLICIES,
  FILE_TRANSFER_MODES,
  ACCESS_TYPES,
  FILES_ONLY_MESSAGE,
  FILES_ONLY_CRITICAL_OPTIONS,
};
