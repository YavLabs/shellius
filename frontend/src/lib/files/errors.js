import { fileErrorCode, fileErrorMessage } from '@/lib/fileTransfer';

/**
 * Messages for the error codes the Files page backend added (as built,
 * feat/files-page-backend). Kept here rather than in lib/fileTransfer.js so
 * the parallel security-fix branch's edits there don't conflict; anything not
 * listed falls through to fileErrorMessage.
 */
const FILES_MESSAGES = {
  SFTP_UNAVAILABLE: 'This server does not offer SFTP, so Files cannot open it. Ask its administrator to enable the sftp subsystem in sshd.',
  SFTP_PERMISSION_DENIED: 'Permission denied: the server does not let this account open that path.',
  DELETE_LIMIT_EXCEEDED: 'Too much to delete in one go (too many files inside, counted across everything selected). Nothing was deleted. Delete smaller folders, or use a terminal.',
  TREE_CHANGED: 'The folder changed while it was being deleted (a folder inside it was moved or replaced by a link), so the delete stopped. Nothing outside it was touched. Refresh and check what is left.',
  UNSAFE_TREE: 'Not deleted: a folder inside can be changed by other users of the server (group- or world-writable and owned by someone else), so deleting everything in it is unsafe. Delete its contents yourself, or fix its permissions first.',
  INVALID_MOVE: 'That move is not possible: an item cannot go into itself, one of its own folders, or the folder it is already in.',
  NOT_SAME_FOLDER: 'Items in one zip must all come from the same folder.',
  TOO_MANY_ITEMS: 'Too many items selected for one zip (at most 1,000).',
  INVALID_ACCESS_TYPE: 'Files-only access is for SSH servers. RDP access always opens a desktop.',
  FILES_ONLY_POLICY: 'The policy for this server allows files-only access, so RDP is not available on it.',
  TOO_MANY_SESSIONS: 'Too many servers are open in Files (at most 10, and 2 per access request). Close one in the rail and try again.',
  WRONG_PROTOCOL: 'This access request is for RDP. Request SSH access to use Files, a terminal or a downloaded key.',
  FILES_ONLY_READ_ONLY: 'Use the Files page in Shellius — this access is download-only, so no key can be downloaded for it.',
};

export function filesErrorMessage(err, fallback) {
  const code = fileErrorCode(err) || err?.response?.data?.error?.code;
  if (code && FILES_MESSAGES[code]) return FILES_MESSAGES[code];
  return fileErrorMessage(err, fallback);
}

export const FILES_ERROR_CODES = Object.keys(FILES_MESSAGES);
