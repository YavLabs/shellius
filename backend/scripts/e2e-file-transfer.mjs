#!/usr/bin/env node
/**
 * e2e-file-transfer.mjs
 *
 * End-to-end proof of the 2.2.0 Files panel API against a REAL sshd: the
 * throwaway `ssh-alpha` container from docker-compose.dev.yml (profile e2e).
 * Everything above SSH is the real code path — the Express routers over
 * HTTP, JWT auth, Redis upload/ticket state, Prisma audit rows — with a real
 * ssh2 connection registered in the terminal hub exactly as terminalService
 * would register one.
 *
 * What it proves:
 *   1. A large upload (FT_E2E_BIG_MB, default 256 MB) in parallel chunks,
 *      one chunk deliberately corrupted (422) and retried, with a resume
 *      check in the middle; the file on the server has the same SHA-256 as
 *      the local one and the manifest hash matches the one computed here.
 *   2. A ranged download (206) equal to the local slice, a full download,
 *      and a "paused + resumed" download whose two halves hash to the file.
 *   3. A folder zip with a nested file, a symlink (not followed) and an
 *      unreadable file (listed in _shellius_skipped.txt).
 *   4. Ending the hub session mid-upload removes the part file on the server.
 *
 * NOT part of `npm test`. Run:
 *   docker compose -f docker-compose.dev.yml --profile e2e up -d --build ssh-alpha
 *   (cd backend && node scripts/e2e-file-transfer.mjs)
 *   docker compose -f docker-compose.dev.yml --profile e2e rm -sf ssh-alpha
 *
 * Needs DATABASE_URL / REDIS_URL (backend/.env) for a migrated database. It
 * creates its own throwaway organization and deletes it at the end. It writes
 * data/e2e-ssh/authorized_keys (bind-mounted into the containers) with a key
 * it generates, and puts back whatever was there before.
 */

import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import express from 'express';
import AdmZip from 'adm-zip';

import prisma from '../src/config/db.js';
import { closeAll } from '../src/config/handles.js';
import terminalRouter from '../src/routes/terminal.js';
import fileDownloadRouter from '../src/routes/fileDownload.js';
import errorHandler from '../src/middleware/errorHandler.js';
import { generateAccessToken } from '../src/utils/jwt.js';
import { generateKeyPair } from '../src/utils/sshKeys.js';
import * as sshConnect from '../src/services/sshConnect.js';
import * as hub from '../src/services/terminalHub.js';
import * as sessionService from '../src/services/sessionService.js';
import { updateFileTransferSettings } from '../src/services/orgService.js';

hub.stopExpiryWatcher();

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEYS_DIR = path.join(REPO, 'data', 'e2e-ssh');
const AUTH_KEYS = path.join(KEYS_DIR, 'authorized_keys');
const SERVICE = process.env.FT_E2E_SERVICE || 'ssh-alpha';
const BIG_MB = parseInt(process.env.FT_E2E_BIG_MB || '256', 10);
const SSH_USER = 'e2e';
const PARALLEL = 3;

const results = [];
let failed = false;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!ok) failed = true;
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);
const rate = (bytes, ms) => `${(bytes / (1024 * 1024) / (ms / 1000)).toFixed(1)} MB/s`;

function containerIp() {
  const id = execFileSync('docker', ['compose', '-f', path.join(REPO, 'docker-compose.dev.yml'), '--profile', 'e2e', 'ps', '-q', SERVICE], {
    encoding: 'utf8',
  }).trim();
  if (!id) throw new Error(`${SERVICE} is not running — start it first (see the header of this file)`);
  return execFileSync('docker', ['inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', id], { encoding: 'utf8' }).trim();
}

function exec(client, command) {
  return new Promise((resolve, reject) => {
    client.exec(command, (err, stream) => {
      if (err) return reject(err);
      let out = '';
      let errOut = '';
      stream.on('data', (d) => (out += d));
      stream.stderr.on('data', (d) => (errOut += d));
      stream.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command}: exit ${code} ${errOut}`))));
    });
  });
}

async function connect(host, privateKey) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const { client } = await sshConnect.connectSsh({ host, port: 22, username: SSH_USER, privateKey });
      return client;
    } catch (err) {
      if (attempt === 19) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return null;
}

// ── Setup ──────────────────────────────────────────────────────────────────

const host = containerIp();
console.log(`target: ${SERVICE} at ${host}`);

const key = await generateKeyPair({ keyType: 'ed25519', comment: 'shellius-e2e-file-transfer' });
await fsp.mkdir(KEYS_DIR, { recursive: true });
const previousAuthKeys = fs.existsSync(AUTH_KEYS) ? await fsp.readFile(AUTH_KEYS, 'utf8') : null;
await fsp.writeFile(AUTH_KEYS, `${previousAuthKeys ? `${previousAuthKeys.trim()}\n` : ''}${key.publicKey.trim()}\n`, { mode: 0o644 });

const suffix = Date.now().toString(36);
const org = await prisma.organization.create({ data: { name: `FT e2e ${suffix}`, slug: `ft-e2e-${suffix}` } });
const user = await prisma.user.create({
  data: { orgId: org.id, email: `ft-e2e-${suffix}@example.com`, name: 'FT e2e', role: 'member', status: 'active' },
});
const settings = await updateFileTransferSettings(org.id, {}); // defaults: 16 MiB chunks, 10 GiB max
const jwt = generateAccessToken({ userId: user.id, orgId: org.id });

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'shellius-ft-e2e-'));
const verify = await connect(host, key.privateKey); // separate connection for server-side checks
const home = (await exec(verify, 'pwd')).trim();
await exec(verify, 'rm -rf ~/ft-e2e && mkdir -p ~/ft-e2e');

async function openHubSession() {
  const client = await connect(host, key.privateKey);
  const stream = await new Promise((resolve, reject) =>
    client.shell({ term: 'xterm-256color', rows: 24, cols: 80 }, (err, s) => (err ? reject(err) : resolve(s)))
  );
  const row = await sessionService.create({
    orgId: org.id,
    userId: user.id,
    sessionType: 'SSH',
    authMethod: 'quick_connect',
    targetHost: host,
    targetPort: 22,
    targetUser: SSH_USER,
    metadata: {},
  });
  hub.create({
    id: row.id,
    orgId: org.id,
    userId: user.id,
    client,
    stream,
    rows: 24,
    cols: 80,
    recordingWriter: null,
    meta: { targetHost: host, targetPort: 22, targetUser: SSH_USER, authMethod: 'quick_connect', serverId: null },
    fileTransfer: { mode: 'FULL', maxBytes: settings.maxBytes, chunkBytes: settings.chunkBytes },
  });
  return row.id;
}

const app = express();
app.use('/api/file-download', fileDownloadRouter);
app.use(express.json());
app.use('/api/terminal', terminalRouter);
app.use(errorHandler);
const server = http.createServer(app);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}`;

async function api(method, url, { json, body, headers = {} } = {}) {
  const res = await fetch(`${BASE}${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${jwt}`,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: json ? JSON.stringify(json) : body,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}

try {
  const sessionId = await openHubSession();
  const S = `/api/terminal/sessions/${sessionId}`;

  // ── 1. Large upload ────────────────────────────────────────────────────
  const bigPath = path.join(tmp, 'big.bin');
  {
    const out = fs.createWriteStream(bigPath);
    for (let i = 0; i < BIG_MB; i += 1) {
      if (!out.write(crypto.randomBytes(1024 * 1024))) await new Promise((r) => out.once('drain', r));
    }
    await new Promise((r) => out.end(r));
  }
  const big = await fsp.readFile(bigPath);
  const bigSha = sha(big);

  const remoteBig = `${home}/ft-e2e/big.bin`;
  const created = await api('POST', `${S}/files/uploads`, { json: { path: 'ft-e2e/big.bin', size: big.length } });
  check('create upload', created.status === 200, `${created.body?.data?.chunkCount} chunks of ${mb(created.body?.data?.chunkBytes)} MB`);
  const { uploadId, chunkBytes, chunkCount } = created.body.data;
  const chunkOf = (i) => big.subarray(i * chunkBytes, Math.min(big.length, (i + 1) * chunkBytes));
  const hashes = Array.from({ length: chunkCount }, (_, i) => sha(chunkOf(i)));
  const sabotaged = Math.min(5, chunkCount - 1);
  let rejectedOnce = null;
  let retries = 0;

  const sendChunk = async (i) => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let data = chunkOf(i);
      if (i === sabotaged && attempt === 0) {
        // The deliberate failure: bytes corrupted in flight, hash unchanged.
        data = Buffer.from(data);
        data[123] ^= 0xff;
      }
      const res = await api('PUT', `${S}/files/uploads/${uploadId}/chunks/${i}`, {
        body: data,
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': hashes[i] },
      });
      if (res.status === 200) return;
      if (i === sabotaged && attempt === 0) rejectedOnce = res;
      retries += 1;
    }
    throw new Error(`chunk ${i} failed 5 times`);
  };

  const t0 = Date.now();
  const order = Array.from({ length: chunkCount }, (_, i) => i).reverse(); // deliberately out of order
  const half = order.splice(0, Math.floor(chunkCount / 2));
  const pool = async (indices) => {
    const queue = [...indices];
    await Promise.all(Array.from({ length: PARALLEL }, async () => {
      while (queue.length) await sendChunk(queue.shift());
    }));
  };
  await pool(half);
  const status = await api('GET', `${S}/files/uploads/${uploadId}`);
  check('resume view lists the chunks received so far', JSON.stringify(status.body.data.received) === JSON.stringify([...half].sort((a, b) => a - b)), `${status.body.data.received.length}/${chunkCount}`);
  const early = await api('POST', `${S}/files/uploads/${uploadId}/complete`);
  check('complete before every chunk → 409 UPLOAD_INCOMPLETE', early.status === 409 && early.body.error.code === 'UPLOAD_INCOMPLETE', `missing ${early.body.error.details?.missing?.length}`);
  await pool(order);
  const done = await api('POST', `${S}/files/uploads/${uploadId}/complete`);
  const uploadMs = Date.now() - t0;
  check('corrupted chunk was refused (422 CHUNK_HASH_MISMATCH) and the retry accepted', rejectedOnce?.status === 422 && rejectedOnce.body.error.code === 'CHUNK_HASH_MISMATCH', `chunk ${sabotaged}, ${retries} retry`);
  const manifest = sha(Buffer.from(hashes.join(''), 'utf8'));
  check('complete upload, manifest hash matches', done.status === 200 && done.body.data.manifestSha256 === manifest, `${mb(big.length)} MB in ${(uploadMs / 1000).toFixed(1)} s (${rate(big.length, uploadMs)})`);
  const remoteSha = (await exec(verify, `sha256sum ${remoteBig}`)).split(' ')[0];
  check('file on the server has the local SHA-256', remoteSha === bigSha, remoteSha.slice(0, 16));
  const leftovers = (await exec(verify, `ls -a ${home}/ft-e2e`)).split('\n').filter((n) => n.includes('.shellius-part-'));
  check('no part file left behind', leftovers.length === 0);

  // ── 2. Ranged / full / resumed download ────────────────────────────────
  const ticket = await api('POST', `${S}/files/download-ticket`, { json: { path: remoteBig } });
  check('download ticket', ticket.status === 200 && ticket.body.data.size === big.length);
  const url = `${BASE}${ticket.body.data.url}`;

  const start = Math.floor(big.length / 3);
  const end = start + 5 * 1024 * 1024 - 1;
  const ranged = await fetch(url, { headers: { Range: `bytes=${start}-${end}` } });
  const rangedBuf = Buffer.from(await ranged.arrayBuffer());
  check('Range → 206 with the exact slice', ranged.status === 206 && ranged.headers.get('content-range') === `bytes ${start}-${end}/${big.length}` && rangedBuf.equals(big.subarray(start, end + 1)), `${mb(rangedBuf.length)} MB at offset ${mb(start)} MB`);

  const t1 = Date.now();
  const full = await fetch(url);
  const fullHash = crypto.createHash('sha256');
  let fullBytes = 0;
  for await (const part of full.body) {
    fullHash.update(part);
    fullBytes += part.length;
  }
  const fullMs = Date.now() - t1;
  check('full download matches', full.status === 200 && fullHash.digest('hex') === bigSha, `${mb(fullBytes)} MB in ${(fullMs / 1000).toFixed(1)} s (${rate(fullBytes, fullMs)})`);

  // "Pause" after ~40 %, then resume where it stopped with the same ticket.
  const pauseAt = Math.floor(big.length * 0.4);
  const ctrl = new AbortController();
  const first = await fetch(url, { signal: ctrl.signal });
  const resumedHash = crypto.createHash('sha256');
  let got = 0;
  try {
    for await (const part of first.body) {
      const take = part.subarray(0, Math.max(0, pauseAt - got));
      resumedHash.update(take);
      got += take.length;
      if (got >= pauseAt) {
        ctrl.abort();
        break;
      }
    }
  } catch {
    /* aborted */
  }
  const rest = await fetch(url, { headers: { Range: `bytes=${got}-` } });
  for await (const part of rest.body) resumedHash.update(part);
  check('paused + resumed download (Range from the pause point) matches', rest.status === 206 && resumedHash.digest('hex') === bigSha, `paused at ${mb(got)} MB`);

  const bad = await fetch(url, { headers: { Range: `bytes=${big.length}-` } });
  check('unsatisfiable range → 416', bad.status === 416 && bad.headers.get('content-range') === `bytes */${big.length}`);

  // ── 3. Folder as zip ───────────────────────────────────────────────────
  await exec(
    verify,
    [
      'mkdir -p ~/ft-e2e/folder/sub/deeper ~/ft-e2e/folder/empty',
      'head -c 5242880 /dev/urandom > ~/ft-e2e/folder/sub/blob.bin',
      "printf 'hello\\n' > ~/ft-e2e/folder/a.txt",
      "printf 'deep\\n' > \"$HOME/ft-e2e/folder/sub/deeper/ünï.txt\"",
      'ln -sf /etc/passwd ~/ft-e2e/folder/passwd-link',
      'echo secret > ~/ft-e2e/folder/locked.txt && chmod 000 ~/ft-e2e/folder/locked.txt',
    ].join(' && ')
  );
  const blobSha = (await exec(verify, 'sha256sum ~/ft-e2e/folder/sub/blob.bin')).split(' ')[0];
  const zt = await api('POST', `${S}/files/download-ticket`, { json: { path: 'ft-e2e/folder', kind: 'zip' } });
  check('zip ticket (pre-walk)', zt.status === 200, `${zt.body?.data?.fileCount} files, ${mb(zt.body?.data?.size)} MB`);
  const t2 = Date.now();
  const zres = await fetch(`${BASE}${zt.body.data.url}`);
  const zbuf = Buffer.from(await zres.arrayBuffer());
  const zip = new AdmZip(zbuf);
  const names = zip.getEntries().map((e) => e.entryName);
  const skipped = names.includes('folder/_shellius_skipped.txt') ? zip.readAsText('folder/_shellius_skipped.txt') : '';
  check(
    'zip streamed with the folder contents',
    zres.status === 200 && zres.headers.get('content-length') === null && sha(zip.readFile('folder/sub/blob.bin')) === blobSha && zip.readAsText('folder/a.txt') === 'hello\n' && names.includes('folder/empty/') && zip.readAsText('folder/sub/deeper/ünï.txt') === 'deep\n',
    `${mb(zbuf.length)} MB zip in ${Date.now() - t2} ms; ${names.length} entries`
  );
  check('symlink not followed, unreadable file skipped, both listed', !names.includes('folder/passwd-link') && !names.includes('folder/locked.txt') && skipped.includes('passwd-link') && skipped.includes('locked.txt'), skipped.split('\n').filter((l) => l.includes('\t')).join(' | '));

  // ── 4. Session end removes the part file ───────────────────────────────
  const pending = await api('POST', `${S}/files/uploads`, { json: { path: 'ft-e2e/abandoned.bin', size: 2 * chunkBytes } });
  await api('PUT', `${S}/files/uploads/${pending.body.data.uploadId}/chunks/0`, {
    body: big.subarray(0, chunkBytes),
    headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Sha256': hashes[0] },
  });
  const before = (await exec(verify, `ls -a ${home}/ft-e2e`)).includes('.shellius-part-');
  await hub.end(sessionId, 'expired');
  const after = (await exec(verify, `ls -a ${home}/ft-e2e`)).includes('.shellius-part-');
  check('ending the session deletes the in-progress part file', before && !after);
  const dead = await fetch(url);
  check('download ticket dies with the session', dead.status === 401);

  const audit = await prisma.auditLog.groupBy({ by: ['action'], where: { orgId: org.id, action: { startsWith: 'session.file.' } }, _count: true });
  console.log('audit rows:', audit.map((a) => `${a.action}×${a._count}`).join(', '));
  const session = await prisma.session.findUnique({ where: { id: sessionId } });
  check('transfers recorded on the session', (session.metadata?.fileTransfers || []).length >= 3, (session.metadata?.fileTransfers || []).map((t) => t.action).join(', '));
} catch (err) {
  check('unexpected error', false, err.stack || err.message);
} finally {
  await exec(verify, 'chmod -R u+rwx ~/ft-e2e 2>/dev/null; rm -rf ~/ft-e2e').catch(() => {});
  verify.end();
  await hub.endAll('shutdown').catch(() => {});
  server.close();
  await fsp.rm(tmp, { recursive: true, force: true });
  if (previousAuthKeys === null) await fsp.rm(AUTH_KEYS, { force: true });
  else await fsp.writeFile(AUTH_KEYS, previousAuthKeys);
  await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await prisma.user.deleteMany({ where: { orgId: org.id } });
  await prisma.organization.delete({ where: { id: org.id } }).catch(() => {});
  await closeAll().catch(() => {});
}

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
