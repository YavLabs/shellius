/**
 * fileTransferHelp — the "Transfer files" instructions shown next to a
 * downloaded SSH key, and the same text written into the credential zip's
 * README.txt. One source for both so the two can never disagree.
 *
 * File names match the zip CredentialDownload builds: `id_ed25519` (private
 * key) and `id_ed25519-cert.pub` (certificate). Do not rename them here
 * without renaming them there.
 */

export const KEY_FILE = 'id_ed25519';
export const CERT_FILE = 'id_ed25519-cert.pub';

// Same options as the backend's connectCommand (accessRequestService): the
// issued key, its certificate, and accept-new so the first connection is not
// blocked by an interactive host-key prompt.
const AUTH_OPTS = `-i ${KEY_FILE} -o CertificateFile=${CERT_FILE} -o StrictHostKeyChecking=accept-new`;

/** IPv6 literals need brackets in user@host:path. */
function hostArg(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

/**
 * POSIX shell quoting for a value pasted into a terminal: left alone when it
 * is plainly safe, otherwise single-quoted (with ' written as '\''), so a
 * username or host can never run anything or split into extra arguments.
 */
export function shellQuote(value) {
  const v = String(value ?? '');
  if (v !== '' && /^[A-Za-z0-9_.@%+=,:/[\]-]+$/.test(v)) return v;
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/**
 * Copy-ready sftp / scp commands. sftp and scp spell the port flag -P
 * (capital), unlike ssh's -p. The user@host part is shell-quoted.
 *
 * @param {{ username: string, host: string, port?: number }} target
 */
export function transferCommands({ username, host, port }) {
  const p = Number.isInteger(Number(port)) && Number(port) > 0 ? Number(port) : 22;
  const remote = shellQuote(`${username}@${hostArg(String(host ?? ''))}`);
  return {
    sftp: `sftp ${AUTH_OPTS} -P ${p} ${remote}`,
    scpDownload: `scp ${AUTH_OPTS} -P ${p} ${remote}:/path/to/file .`,
    scpUpload: `scp ${AUTH_OPTS} -P ${p} ./local-file ${remote}:/path/to/destination/`,
    scpFolder: `scp -r ${AUTH_OPTS} -P ${p} ${remote}:/path/to/folder .`,
  };
}

/**
 * WinSCP 6.x login steps. Text in `backticks` is a literal value; the UI
 * renders it as code, the README as plain text.
 */
export function winscpSteps({ username, host, port }) {
  return [
    'Open WinSCP 6 or later. In the Login dialog, select `New Site`.',
    'File protocol: `SFTP`.',
    `Host name: \`${host}\`. Port number: \`${port || 22}\`. User name: \`${username}\`. Leave the password empty.`,
    'Click `Advanced...`, then open `SSH` > `Authentication`.',
    `Private key file: choose \`${KEY_FILE}\` from the unzipped folder (set the file dialog to show all files). When WinSCP offers to convert the key to PuTTY format, accept, and save the \`.ppk\` next to the original.`,
    `Certificate to use with the private key: choose \`${CERT_FILE}\`.`,
    'Click `OK`, then `Login`. Accept the host key on the first connection.',
  ];
}

export const FILEZILLA_NOTE =
  'FileZilla does not support SSH certificates, so it cannot log in with these credentials. ' +
  "Use the Files panel in Shellius's web terminal, WinSCP, or the sftp / scp commands instead.";

export const VPN_NOTE =
  'This server has a private address. sftp, scp and WinSCP connect from your own machine, so your ' +
  "machine must be on the server's network (for example over VPN). The Files panel in the web " +
  'terminal connects from Shellius and does not need the VPN.';

export const PANEL_NOTE =
  "The Files panel's download-only setting applies to the web terminal only. With these credentials, " +
  "the server's own file permissions decide what you can read and write. Every connection is still " +
  'tied to this access request.';

export function expiryNote(expiresAt) {
  if (!expiresAt) return 'These credentials are short-lived and stop working when this access request expires.';
  return `These credentials stop working at ${new Date(expiresAt).toLocaleString()}, when this access request expires.`;
}

const plain = (s) => s.replace(/`([^`]*)`/g, '$1');

/**
 * README.txt for the credential zip: connect instructions plus the same
 * file-transfer help shown on screen.
 *
 * @param {object} o
 * @param {string} o.serverLabel  hostname (and address) for the header
 * @param {string} o.username
 * @param {string} o.host         address the commands connect to
 * @param {number} o.port
 * @param {string} [o.expiresAt]
 * @param {string} o.connectCommand
 * @param {boolean} [o.privateAddress]
 */
export function buildCredentialReadme({ serverLabel, username, host, port, expiresAt, connectCommand, privateAddress }) {
  const cmds = transferCommands({ username, host, port });
  const steps = winscpSteps({ username, host, port });
  const lines = [
    'Shellius — temporary SSH access',
    '================================',
    '',
    `Server:   ${serverLabel}`,
    `User:     ${username || ''}`,
    `Port:     ${port || 22}`,
  ];
  if (expiresAt) lines.push(`Expires:  ${new Date(expiresAt).toLocaleString()}`);
  lines.push(
    '',
    'Unzip this archive, then from inside the folder run:',
    '',
    `  Linux/macOS:  chmod 600 ${KEY_FILE} && bash connect.sh`,
    `  Manual:       ${connectCommand}`,
    '',
    'The private key is short-lived and tied to this access request. It',
    'cannot be downloaded again.',
    '',
    '',
    'Transfer files',
    '--------------',
    '',
    'Command line (OpenSSH; run from inside the unzipped folder):',
    '',
    `  Interactive:      ${cmds.sftp}`,
    `  Download a file:  ${cmds.scpDownload}`,
    `  Upload a file:    ${cmds.scpUpload}`,
    `  Download folder:  ${cmds.scpFolder}`,
    '',
    'WinSCP (6.x):',
    '',
    ...steps.map((s, i) => `  ${i + 1}. ${plain(s)}`),
    '',
    `FileZilla: ${FILEZILLA_NOTE}`,
    '',
  );
  if (privateAddress) lines.push(VPN_NOTE, '');
  lines.push(expiryNote(expiresAt), '', PANEL_NOTE, '');
  return lines.join('\n');
}
