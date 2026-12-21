/**
 * loginName.js — what a Unix login name (Server.sshUser, a policy's
 * allowedPrincipals) may look like.
 *
 * These end up as the user part of `user@host` on native ssh / sftp / scp
 * command lines (the CLI, the copy-paste commands on the credential card), in
 * certificate principals and in check-principals on the host. A value that
 * starts with "-" can be read as an option (`-oProxyCommand=…`), and
 * whitespace or shell metacharacters break the commands people copy. So the
 * accepted shape is the portable POSIX/useradd one: a letter or underscore,
 * then letters, digits, `_`, `.`, `-`, optionally ending in `$` (Samba
 * machine accounts), at most 64 characters, case-insensitive.
 *
 * Checked on create/update only, so rows written before this rule keep
 * working until someone edits them.
 */

import ApiError from './ApiError.js';

export const LOGIN_NAME_RE = /^[a-z_][a-z0-9_.-]*\$?$/i;
export const LOGIN_NAME_MAX = 64;

export function isValidLoginName(value) {
  return typeof value === 'string' && value.length <= LOGIN_NAME_MAX && LOGIN_NAME_RE.test(value);
}

/**
 * @param {unknown} value
 * @param {string} field - name for the error message
 * @param {{ allowEmpty?: boolean }} [opts] - '' / null / undefined pass (field not being set)
 */
export function assertLoginName(value, field, { allowEmpty = true } = {}) {
  if (value === undefined || value === null || value === '') {
    if (allowEmpty) return;
    throw new ApiError(400, `${field} is required`, { code: 'INVALID_LOGIN_NAME' });
  }
  if (!isValidLoginName(value)) {
    throw new ApiError(
      400,
      `${field} "${String(value).slice(0, 80)}" is not a valid login name (letters, digits, _ . -, starting with a letter or _, at most ${LOGIN_NAME_MAX} characters)`,
      { code: 'INVALID_LOGIN_NAME' }
    );
  }
}

export function assertLoginNames(values, field) {
  if (values === undefined || values === null) return;
  if (!Array.isArray(values)) throw new ApiError(400, `${field} must be an array`, { code: 'INVALID_LOGIN_NAME' });
  for (const v of values) assertLoginName(v, field, { allowEmpty: false });
}

export default { LOGIN_NAME_RE, LOGIN_NAME_MAX, isValidLoginName, assertLoginName, assertLoginNames };
