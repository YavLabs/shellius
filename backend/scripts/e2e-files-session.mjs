#!/usr/bin/env node
/**
 * e2e-files-session.mjs
 *
 * End-to-end proof of the 2.2.0 Files page backend against REAL sshd
 * containers (started by scripts/e2e-files-session.sh — run that, not this
 * file directly). Everything above SSH is the real code path, in process:
 * the /api/files, /api/terminal and /api/file-download routers over HTTP,
 * the terminal WebSocket, JWT auth, Redis, Prisma rows and audit.
 *
 * What it proves:
 *   A. Keystore (credential-mode) server, FILES_ONLY request:
 *      POST /api/files/sessions opens a files session (SFTP only); batch
 *      mkdir -p, chunked upload, list, move (and INVALID_MOVE), multi-path
 *      zip, recursive delete all work on it; keep-alive; it is listed by
 *      /api/files/sessions and not by /api/terminal/sessions; the terminal
 *      WebSocket refuses the same request with 4403; DELETE ends it (SFTP
 *      Session row, files_session.open/close audit).
 *   B. Certificate-mode server (sshd trusts the org CA):
 *      - a SHELL request opens a web terminal (shell prompt);
 *      - a FILES_ONLY request opens a Files session with the backend's own
 *        force-command=internal-sftp certificate, and file operations work;
 *      - the FILES_ONLY certificate handed to a native client really gives
 *        SFTP and no shell: `ssh … 'echo …'` runs nothing, `ssh -tt` gets no
 *        PTY, while `sftp` and `scp -s` work. A SHELL certificate runs the
 *        command (control).
 *
 * Env (set by the .sh): FILES_E2E_KEY_HOST, FILES_E2E_CA_HOST,
 * FILES_E2E_KEY_DIR (authorized_keys of the key container),
 * FILES_E2E_CA_DIR (ca.pub of the CA container). DATABASE_URL / REDIS_URL
 * from backend/.env. Creates its own organization and deletes it at the end.
 */

import 'dotenv/config';
import crypto from 'crypto';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import http from 'http';
import net from 'net';
import { execFile } from 'child_process';
import express from 'express';
import AdmZip from 'adm-zip';
import WebSocket from 'ws';

import prisma from '../src/config/db.js';
import { closeAll } from '../src/config/handles.js';
import filesRouter from '../src/routes/files.js';
import terminalRouter from '../src/routes/terminal.js';
import fileDownloadRouter from '../src/routes/fileDownload.js';
import errorHandler from '../src/middleware/errorHandler.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { generateKeyPair } from '../src/utils/sshKeys.js';
import { encrypt } from '../src/utils/crypto.js';
import * as hub from '../src/services/terminalHub.js';
import * as wsTicketService from '../src/services/wsTicketService.js';
import { attachWebSocketServer } from '../src/services/terminalService.js';
import { generateCaKeyPair, getPublicKey } from '../src/services/caService.js';
import { generateSshCredentials } from '../src/services/accessRequestService.js';
import { updateFileTransferSettings } from '../src/services/orgService.js';

hub.stopExpiryWatcher();

const KEY_HOST = process.env.FILES_E2E_KEY_HOST;
const CA_HOST = process.env.FILES_E2E_CA_HOST;
const KEY_DIR = process.env.FILES_E2E_KEY_DIR;
const CA_DIR = process.env.FILES_E2E_CA_DIR;
if (!KEY_HOST || !CA_HOST || !KEY_DIR || !CA_DIR) {
  console.error('Run this through scripts/e2e-files-session.sh (it starts the sshd containers).');
  process.exit(2);
}
const SSH_USER = 'e2e';
const MIB = 1024 * 1024;

let failed = false;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed = true;
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

// ── Setup ──────────────────────────────────────────────────────────────────

const suffix = Date.now().toString(36);
const org = await prisma.organization.create({ data: { name: `Files e2e ${suffix}`, slug: `files-e2e-${suffix}` } });
const user = await prisma.user.create({
  data: { orgId: org.id, email: `files-e2e-${suffix}@example.com`, name: 'Files e2e', role: 'member', status: 'active' },
});
const customer = await prisma.customer.create({ data: { orgId: org.id, name: 'Files e2e', slug: `files-e2e-${suffix}` } });
await updateFileTransferSettings(org.id, { chunkBytes: MIB });
const jwt = generateAccessToken({ userId: user.id, orgId: org.id });

// Keystore identity for the key container.
const key = await generateKeyPair({ keyType: 'ed25519', comment: 'shellius-files-e2e' });
await fsp.writeFile(path.join(KEY_DIR, 'authorized_keys'), `${key.publicKey.trim()}\n`, { mode: 0o644 });
const sshKey = await prisma.sshKey.create({
  data: {
    orgId: org.id,
    name: 'files-e2e',
    keyType: 'ed25519',
    publicKey: key.publicKey.trim(),
    privateKeyEncrypted: encrypt(key.privateKey),
    fingerprint: key.fingerprint,
  },
});
const credential = await prisma.credential.create({
  data: { orgId: org.id, name: 'files-e2e', username: SSH_USER, authType: 'key', sshKeyId: sshKey.id },
});

// The org CA, trusted by the CA container.
await generateCaKeyPair(org.id, 'files-e2e-ca');
await fsp.writeFile(path.join(CA_DIR, 'ca.pub'), `${(await getPublicKey(org.id)).trim()}\n`, { mode: 0o644 });

const keySrv = await prisma.server.create({
  data: {
    orgId: org.id,
    customerId: customer.id,
    hostname: 'sfe2e-key',
    ipAddress: KEY_HOST,
    port: 22,
    environment: 'dev',
    protocol: 'ssh',
    sshUser: SSH_USER,
    authMode: 'credential',
    credentialId: credential.id,
    provisionStatus: 'provisioned',
  },
});
const caSrv = await prisma.server.create({
  data: {
    orgId: org.id,
    customerId: customer.id,
    hostname: 'sfe2e-ca',
    ipAddress: CA_HOST,
    port: 22,
    environment: 'dev',
    protocol: 'ssh',
    sshUser: SSH_USER,
    provisionStatus: 'provisioned',
  },
});

const approved = (server, accessType) =>
  prisma.accessRequest.create({
    data: {
      orgId: org.id,
      requesterId: user.id,
      serverId: server.id,
      reason: 'files e2e',
      requestedDuration: 3600,
      requestedPrincipal: SSH_USER,
      protocol: 'SSH',
      status: 'APPROVED',
      approvedAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
      fileTransferMode: 'FULL',
      accessType,
    },
  });

const app = express();
app.use('/api/file-download', fileDownloadRouter);
app.use(express.json());
app.use('/api/files', filesRouter);
app.use('/api/terminal', terminalRouter);
app.use(errorHandler);
const server = http.createServer(app);
attachWebSocketServer(server);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;

async function api(method, url, { json, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: { Authorization: `Bearer ${jwt}`, ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: json ? JSON.stringify(json) : body,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let parsed = null;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    /* binary */
  }
  return { status: res.status, body: parsed, raw: buf, headers: res.headers };
}

async function waitForSsh(host) {
  for (let i = 0; i < 60; i += 1) {
    const ok = await new Promise((resolve) => {
      const sock = new net.Socket();
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => resolve(false));
      sock.connect(22, host);
    }).catch(() => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`sshd on ${host} did not come up`);
}

/** Open a terminal WebSocket for a request: { code, reason } on close, or { prompt } once the shell prints. */
async function terminal(requestId) {
  const { ticket } = await wsTicketService.issue({ userId: user.id, orgId: org.id, purpose: 'ssh', params: { requestId } });
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/api/terminal/ssh?t=${encodeURIComponent(ticket)}&rows=24&cols=80`);
    let out = '';
    let sessionId = null;
    const timer = setTimeout(() => {
      ws.terminate();
      resolve({ timeout: true, out });
    }, 20000);
    ws.on('message', (data, isBinary) => {
      const text = data.toString('utf8');
      if (!isBinary && text.startsWith('{"type":')) {
        const msg = JSON.parse(text);
        if (msg.type === 'connected') sessionId = msg.sessionId;
        return;
      }
      out += text;
      if (/e2e@sfe2e-\w+:/.test(out)) {
        clearTimeout(timer);
        ws.send(JSON.stringify({ type: 'close' }));
        resolve({ prompt: true, sessionId, out });
      }
    });
    ws.on('close', (code, reason) => {
      clearTimeout(timer);
      resolve({ code, reason: reason.toString('utf8'), out });
    });
  });
}

async function upload(S, remotePath, buf) {
  const created = await api('POST', `${S}/files/uploads`, { json: { path: remotePath, size: buf.length } });
  if (created.status !== 200) return created;
  const { uploadId, chunkBytes, chunkCount } = created.body.data;
  for (let i = 0; i < chunkCount; i += 1) {
    const chunk = buf.subarray(i * chunkBytes, Math.min(buf.length, (i + 1) * chunkBytes));
    const put = await api('PUT', `${S}/files/uploads/${uploadId}/chunks/${i}`, {
      body: chunk,
      headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': sha(chunk) },
    });
    if (put.status !== 200) return put;
  }
  return api('POST', `${S}/files/uploads/${uploadId}/complete`);
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'shellius-files-e2e-'));
const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=10'];

async function nativeCreds(requestId, name) {
  const creds = await generateSshCredentials({ requestId, callerId: user.id });
  const keyPath = path.join(tmp, name);
  await fsp.writeFile(keyPath, creds.privateKey.endsWith('\n') ? creds.privateKey : `${creds.privateKey}\n`, { mode: 0o600 });
  await fsp.writeFile(`${keyPath}-cert.pub`, `${creds.certificate.trim()}\n`, { mode: 0o644 });
  return { creds, keyPath, certPath: `${keyPath}-cert.pub` };
}

async function run(cmd, args, { input } = {}) {
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { timeout: 30000 }, (err, stdout, stderr) =>
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout), stderr: String(stderr) })
    );
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

try {
  await waitForSsh(KEY_HOST);
  await waitForSsh(CA_HOST);

  // ── A. Keystore server, FILES_ONLY ──────────────────────────────────────
  const arKey = await approved(keySrv, 'FILES_ONLY');
  const opened = await api('POST', '/api/files/sessions', { json: { requestId: arKey.id } });
  const fs1 = opened.body?.data?.session;
  check('A1 files session opens on a Keystore server (FILES_ONLY)', opened.status === 201 && fs1?.kind === 'files' && fs1?.accessType === 'FILES_ONLY', `status ${opened.status} ${JSON.stringify(opened.body?.error || '')}`);
  const S = `/api/terminal/sessions/${fs1.id}`;

  const lists = [await api('GET', '/api/files/sessions'), await api('GET', '/api/terminal/sessions')];
  check(
    'A2 listed by /api/files/sessions, not by /api/terminal/sessions',
    lists[0].body.data.sessions.some((s) => s.id === fs1.id) && !lists[1].body.data.sessions.some((s) => s.id === fs1.id)
  );

  const home = (await api('GET', `${S}/files`)).body.data.home;
  const base = `${home}/files-e2e`;
  await api('DELETE', `${S}/files`, { json: { paths: [base], recursive: true } });
  const mk = await api('POST', `${S}/files/mkdir`, { json: { paths: [`${base}/up/a/b`, `${base}/up/c`], parents: true } });
  check('A3 batch mkdir -p', mk.status === 200 && mk.body.data.entries.length === 2 && mk.body.data.entries.every((e) => e.type === 'dir'), `status ${mk.status}`);

  const payload = crypto.randomBytes(Math.floor(2.5 * MIB));
  const up = await upload(S, `${base}/up/c/data.bin`, payload);
  check('A4 chunked upload on a files session', up.status === 200 && up.body.data.entry.size === payload.length, `status ${up.status}`);
  await upload(S, `${base}/up/notes.txt`, Buffer.from('hello files page\n'));

  const mv = await api('POST', `${S}/files/move`, { json: { paths: [`${base}/up/notes.txt`], to: `${base}/up/a/b` } });
  const bad = await api('POST', `${S}/files/move`, { json: { paths: [`${base}/up/a`], to: `${base}/up/a/b` } });
  check(
    'A5 move into a folder; into its own subfolder is INVALID_MOVE',
    mv.body?.data?.moved?.[0]?.path === `${base}/up/a/b/notes.txt` && bad.body?.data?.failed?.[0]?.code === 'INVALID_MOVE'
  );

  const ticket = await api('POST', `${S}/files/download-ticket`, { json: { kind: 'zip', paths: [`${base}/up/a`, `${base}/up/c`] } });
  const zipRes = ticket.status === 200 ? await api('GET', ticket.body.data.url) : null;
  let zipOk = false;
  if (zipRes?.status === 200) {
    const zip = new AdmZip(zipRes.raw);
    const names = zip.getEntries().map((e) => e.entryName);
    zipOk =
      names.includes('up-2-items/a/b/notes.txt') &&
      names.includes('up-2-items/c/data.bin') &&
      sha(zip.readFile('up-2-items/c/data.bin')) === sha(payload);
  }
  check('A6 multi-path zip (same folder) has both items, content intact', zipOk, `ticket ${ticket.status} zip ${zipRes?.status}`);

  const ka = await api('POST', `/api/files/sessions/${fs1.id}/keepalive`);
  check('A7 keep-alive', ka.status === 200 && !!ka.body.data.idleEndsAt);

  const ws = await terminal(arKey.id);
  check('A8 terminal WebSocket refuses the FILES_ONLY request with 4403', ws.code === 4403 && ws.reason === 'This access is files only — open it from Files', `${ws.code} ${ws.reason}`);

  const del = await api('DELETE', `${S}/files`, { json: { paths: [`${base}/up`], recursive: true } });
  const gone = await api('GET', `${S}/files?path=${encodeURIComponent(`${base}/up`)}`);
  check('A9 recursive delete of a non-empty tree', del.body?.data?.deleted?.length === 1 && gone.status === 404, `deleted ${JSON.stringify(del.body?.data)}`);
  await api('DELETE', `${S}/files`, { json: { paths: [base], recursive: true } });

  const closed = await api('DELETE', `/api/files/sessions/${fs1.id}`);
  const row = await prisma.session.findUnique({ where: { id: fs1.id } });
  const audits = await prisma.auditLog.findMany({ where: { orgId: org.id, resourceId: fs1.id, action: { startsWith: 'files_session.' } } });
  check(
    'A10 close: SFTP Session row ended, files_session.open + .close audited',
    closed.status === 200 && row.sessionType === 'SFTP' && row.status === 'ENDED' && audits.length === 2,
    `${row.sessionType} ${row.status} audits=${audits.map((a) => a.action)}`
  );

  // ── B. Certificate server ───────────────────────────────────────────────
  const arShell = await approved(caSrv, 'SHELL');
  const term = await terminal(arShell.id);
  check('B1 SHELL request on a certificate server opens a web terminal', term.prompt === true, term.prompt ? 'shell prompt seen' : term.timeout ? 'timeout' : `${term.code} ${term.reason}`);
  if (term.sessionId) await hub.end(term.sessionId, 'closed').catch(() => {});

  const arFiles = await approved(caSrv, 'FILES_ONLY');
  const caOpen = await api('POST', '/api/files/sessions', { json: { requestId: arFiles.id } });
  const fs2 = caOpen.body?.data?.session;
  check('B2 FILES_ONLY Files session with the backend\'s force-command certificate', caOpen.status === 201 && fs2?.authMethod === 'certificate', `status ${caOpen.status} ${JSON.stringify(caOpen.body?.error || '')}`);
  if (fs2) {
    const S2 = `/api/terminal/sessions/${fs2.id}`;
    const caHome = (await api('GET', `${S2}/files`)).body?.data?.home;
    const up2 = await upload(S2, `${caHome}/via-files-only.txt`, Buffer.from('uploaded through a files-only certificate\n'));
    const listing = await api('GET', `${S2}/files`);
    check(
      'B3 upload + list over the files-only certificate',
      up2.status === 200 && listing.body.data.entries.some((e) => e.name === 'via-files-only.txt'),
      `upload ${up2.status}`
    );
    await api('DELETE', `/api/files/sessions/${fs2.id}`);
  }

  const wsFiles = await terminal(arFiles.id);
  check('B4 terminal WebSocket refuses the FILES_ONLY certificate request (4403)', wsFiles.code === 4403);

  // Native clients with the downloaded FILES_ONLY certificate.
  const filesOnly = await nativeCreds(arFiles.id, 'files_only');
  const inspect = await run('ssh-keygen', ['-L', '-f', filesOnly.certPath]);
  check(
    'B5 downloaded FILES_ONLY cert: force-command internal-sftp, no extensions',
    /force-command internal-sftp/.test(inspect.stdout) && /Extensions:\s*\(none\)/.test(inspect.stdout.replace(/\n\s+/g, ' ')),
    inspect.stdout.split('\n').filter((l) => /Critical|force|Extensions|permit/.test(l)).map((l) => l.trim()).join(' | ')
  );
  const sshArgs = (c) => [...SSH_OPTS, '-i', c.keyPath, '-o', `CertificateFile=${c.certPath}`, `${SSH_USER}@${CA_HOST}`];
  const cmd = await run('ssh', [...sshArgs(filesOnly), 'echo SHELL_OK_MARKER; id']);
  check('B6 ssh with the FILES_ONLY cert runs no command', !cmd.stdout.includes('SHELL_OK_MARKER') && !cmd.stdout.includes('uid='), `exit ${cmd.code} stdout=${JSON.stringify(cmd.stdout.slice(0, 80))}`);
  const tty = await run('ssh', ['-tt', ...sshArgs(filesOnly)], { input: 'echo SHELL_OK_MARKER\nexit\n' });
  check(
    'B7 ssh -tt with the FILES_ONLY cert gets no PTY and no shell',
    /PTY allocation request failed/i.test(tty.stderr) && !tty.stdout.includes('SHELL_OK_MARKER'),
    `exit ${tty.code} stderr=${JSON.stringify(tty.stderr.trim().slice(0, 120))}`
  );
  const local = path.join(tmp, 'native-upload.txt');
  await fsp.writeFile(local, 'native sftp upload\n');
  const sftp = await run('sftp', [...SSH_OPTS, '-i', filesOnly.keyPath, '-o', `CertificateFile=${filesOnly.certPath}`, '-b', '-', `${SSH_USER}@${CA_HOST}`], {
    input: `put ${local} native-upload.txt\nls -1\nrm native-upload.txt\n`,
  });
  check('B8 sftp with the FILES_ONLY cert works (put, ls, rm)', sftp.code === 0 && sftp.stdout.includes('native-upload.txt'), `exit ${sftp.code} ${sftp.stderr.trim().slice(0, 120)}`);
  const scp = await run('scp', ['-s', ...SSH_OPTS, '-i', filesOnly.keyPath, '-o', `CertificateFile=${filesOnly.certPath}`, local, `${SSH_USER}@${CA_HOST}:scp-upload.txt`]);
  check('B9 scp -s (SFTP mode) with the FILES_ONLY cert works', scp.code === 0, `exit ${scp.code} ${scp.stderr.trim().slice(0, 120)}`);

  // Control: a SHELL certificate does run the command.
  const shellCreds = await nativeCreds(arShell.id, 'shell');
  const control = await run('ssh', [...sshArgs(shellCreds), 'echo SHELL_OK_MARKER; id']);
  check('B10 control: ssh with a SHELL cert runs the command', control.stdout.includes('SHELL_OK_MARKER') && control.stdout.includes('uid='), `exit ${control.code}`);
  await run('ssh', [...sshArgs(shellCreds), 'rm -f scp-upload.txt via-files-only.txt']);
} catch (err) {
  console.error(err);
  failed = true;
} finally {
  await hub.endAll('shutdown').catch(() => {});
  await new Promise((r) => server.close(() => r()));
  await fsp.rm(tmp, { recursive: true, force: true });
  await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await prisma.accessRequest.updateMany({ where: { orgId: org.id }, data: { certificateId: null } });
  await prisma.certificate.deleteMany({ where: { orgId: org.id } });
  await prisma.accessRequest.deleteMany({ where: { orgId: org.id } });
  await prisma.server.deleteMany({ where: { orgId: org.id } });
  await prisma.credential.deleteMany({ where: { orgId: org.id } });
  await prisma.sshKey.deleteMany({ where: { orgId: org.id } });
  await prisma.caKeyPair.deleteMany({ where: { orgId: org.id } });
  await prisma.customer.deleteMany({ where: { orgId: org.id } });
  await prisma.user.deleteMany({ where: { orgId: org.id } });
  await prisma.organization.delete({ where: { id: org.id } }).catch(() => {});
  await closeAll().catch(() => {});
}

console.log(failed ? '\nFAILED' : '\nALL PASSED');
process.exit(failed ? 1 : 0);
