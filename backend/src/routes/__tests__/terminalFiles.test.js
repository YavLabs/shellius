/**
 * Files panel API (2.2.0) — routes/terminalFiles.js, routes/fileDownload.js
 * and services/sftpService.js, end to end over HTTP.
 *
 * The SSH side is faked (services/__tests__/fakeSftp.js): an ssh2-shaped SFTP
 * client over a temp directory, handed out by a fake ssh2 Client registered
 * in the real terminalHub. Everything else is real — JWT auth, the tenant
 * chain, Redis upload/ticket state, Prisma audit rows and Session.metadata —
 * so the suite skips (dbReachable pattern) without a live Postgres + Redis.
 */

import fs from 'fs';
import { PassThrough, Readable } from 'stream';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';
import AdmZip from 'adm-zip';

import prisma from '../../config/db.js';
import redis from '../../config/redis.js';
import terminalRouter from '../terminal.js';
import fileDownloadRouter from '../fileDownload.js';
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import { generateApiToken } from '../../utils/apiToken.js';
import * as hub from '../../services/terminalHub.js';
import * as sessionService from '../../services/sessionService.js';
import * as sftpService from '../../services/sftpService.js';
import { updateFileTransferSettings } from '../../services/orgService.js';
import { FakeSftp, FakeClient, FakeStream, makeRemoteRoot } from '../../services/__tests__/fakeSftp.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from '../../services/__tests__/testDbHelper.js';

hub.stopExpiryWatcher();

const MIB = 1024 * 1024;
const HOME = '/home/tester';
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function buildApp() {
  const app = express();
  // So a test can play a second client address with X-Forwarded-For.
  app.set('trust proxy', true);
  app.use('/api/file-download', fileDownloadRouter);
  app.use(express.json());
  app.use('/api/terminal', terminalRouter);
  app.use(errorHandler);
  return app;
}

function binary(res, cb) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

let reachable = false;
let org;
let user;
let other;
let jwt;
let otherJwt;
const app = buildApp();
const opened = [];

/** A live hub session on a fresh fake filesystem. */
async function openSession(mode, { owner = user, posixRename = true } = {}) {
  const root = await makeRemoteRoot(HOME);
  const sftp = new FakeSftp(root, { home: HOME, posixRename });
  const client = new FakeClient(sftp);
  const row = await sessionService.create({
    orgId: org.id,
    userId: owner.id,
    sessionType: 'SSH',
    authMethod: 'quick_connect',
    targetHost: '10.0.0.9',
    targetPort: 22,
    targetUser: 'tester',
    metadata: {},
  });
  const markers = [];
  hub.create({
    id: row.id,
    orgId: org.id,
    userId: owner.id,
    client,
    stream: new FakeStream(),
    rows: 24,
    cols: 80,
    recordingWriter: { write() {}, marker: (l) => markers.push(l), close() {}, waitUpload: async () => null },
    meta: { targetHost: '10.0.0.9', targetPort: 22, targetUser: 'tester', authMethod: 'quick_connect', serverId: null },
    fileTransfer: { mode, maxBytes: 10 * 1024 * MIB, chunkBytes: MIB },
  });
  const s = { id: row.id, root, sftp, client, markers, local: (p) => path.join(root, p) };
  opened.push(s);
  return s;
}

const api = (s) => `/api/terminal/sessions/${s.id}`;
const auth = (r, token = jwt) => r.set('Authorization', `Bearer ${token}`);

async function putChunk(s, uploadId, index, buf, hash = sha(buf)) {
  return auth(request(app).put(`${api(s)}/files/uploads/${uploadId}/chunks/${index}`))
    .set('Content-Type', 'application/octet-stream')
    .set('X-Chunk-Sha256', hash)
    .send(buf);
}

// Download audits are written when the response stream finishes, i.e. after
// supertest already has the body. Poll instead of sleeping a fixed time: a
// fixed 50 ms was flaky under a loaded full-suite run.
async function waitForAudits(where, count = 1, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await prisma.auditLog.findMany({ where, orderBy: { createdAt: 'asc' } });
    if (rows.length >= count || Date.now() > deadline) return rows;
    await new Promise((r) => setTimeout(r, 25));
  }
}

// The session-history entry (metadata.fileTransfers) is written after the
// download's audit row, so waiting for the audit is not enough: poll for it.
async function waitForTransfers(sessionId, count = 1, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await prisma.session.findUnique({ where: { id: sessionId } });
    const list = Array.isArray(row?.metadata?.fileTransfers) ? row.metadata.fileTransfers : [];
    if (list.length >= count || Date.now() > deadline) return list;
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function lastAudit(action, sessionId) {
  return prisma.auditLog.findFirst({ where: { orgId: org.id, action, resourceId: sessionId }, orderBy: { createdAt: 'desc' } });
}

beforeAll(async () => {
  reachable = await dbReachable();
  if (!reachable) {
    console.warn('[skip] terminalFiles: no live DB');
    return;
  }
  org = await createTestOrg();
  user = await createTestUser(org.id, { role: 'member', name: 'Files User' });
  other = await createTestUser(org.id, { role: 'member', name: 'Someone Else' });
  jwt = generateAccessToken({ userId: user.id, orgId: org.id });
  otherJwt = generateAccessToken({ userId: other.id, orgId: org.id });
  await updateFileTransferSettings(org.id, { chunkBytes: MIB });
});

afterAll(async () => {
  if (!reachable || !org) return;
  for (const s of opened) {
    await hub.end(s.id, 'closed').catch(() => {});
    await fsp.chmod(s.root, 0o700).catch(() => {});
    await fsp.rm(s.root, { recursive: true, force: true }).catch(() => {});
  }
  await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await cleanupOrg(org.id);
});

const live = (name, fn, timeout) =>
  test(
    name,
    async () => {
      if (!reachable) return;
      await fn();
    },
    timeout
  );

// ---------------------------------------------------------------------------
// Ownership and mode
// ---------------------------------------------------------------------------

describe('ownership and mode enforcement', () => {
  live('another user\'s session is refused; an unknown one is 404', async () => {
    const s = await openSession('FULL');
    const res = await auth(request(app).get(`${api(s)}/files`), otherJwt);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SESSION_FORBIDDEN');
    const missing = await auth(request(app).get('/api/terminal/sessions/nope/files'));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('SESSION_NOT_FOUND');
  });

  live('an API token never reaches the Files API, in any path spelling', async () => {
    const s = await openSession('FULL');
    await fsp.writeFile(s.local(`${HOME}/t.txt`), 'token');
    const { token, hash, prefix } = generateApiToken('personal');
    await prisma.apiToken.create({
      data: { orgId: org.id, userId: user.id, kind: 'personal', name: 'ft test', tokenHash: hash, tokenPrefix: prefix, scopes: [], expiresAt: new Date(Date.now() + 3600_000) },
    });
    const id = s.id;
    const probes = [
      request(app).get(`/api/terminal/sessions/${id}/files`),
      request(app).get(`/api/Terminal/sessions/${id}/files`),
      request(app).get(`/api/TERMINAL/sessions/${id}/files/stat`).query({ path: 't.txt' }),
      request(app).post(`/api/Terminal/sessions/${id}/files/download-ticket`).send({ path: 't.txt' }),
      request(app).post(`/api/terminal//sessions/${id}/files/mkdir`).send({ path: 'd' }),
      request(app).post(`/api/Terminal/ws-ticket`).send({}),
    ];
    for (const probe of probes) {
      const res = await auth(probe, token);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('TOKEN_NOT_ALLOWED_HERE');
    }
    expect(fs.existsSync(s.local(`${HOME}/d`))).toBe(false);
    await prisma.apiToken.deleteMany({ where: { orgId: org.id } });
  });

  live('NONE: nothing works, not even listing', async () => {
    const s = await openSession('NONE');
    const res = await auth(request(app).get(`${api(s)}/files`));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FILE_TRANSFER_DISABLED');
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'x' });
    expect(t.body.error.code).toBe('FILE_TRANSFER_DISABLED');
    expect(await lastAudit('session.file.download.denied', s.id)).not.toBeNull();
  });

  live('DOWNLOAD: browse and download, every change refused and audited as .denied', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.writeFile(s.local(`${HOME}/a.txt`), 'hello');
    const ls = await auth(request(app).get(`${api(s)}/files`));
    expect(ls.status).toBe(200);
    expect(ls.body.data.fileTransfer).toEqual({ mode: 'DOWNLOAD', maxBytes: 10 * 1024 * MIB, chunkBytes: MIB });

    const cases = [
      [request(app).post(`${api(s)}/files/mkdir`).send({ path: 'd' }), 'session.file.mkdir.denied'],
      [request(app).post(`${api(s)}/files/rename`).send({ from: 'a.txt', to: 'b.txt' }), 'session.file.rename.denied'],
      [request(app).delete(`${api(s)}/files`).query({ path: 'a.txt' }), 'session.file.delete.denied'],
      [request(app).post(`${api(s)}/files/uploads`).send({ path: 'u.bin', size: 3 }), 'session.file.upload.denied'],
    ];
    for (const [req, action] of cases) {
      const res = await auth(req);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('UPLOAD_NOT_ALLOWED');
      const row = await lastAudit(action, s.id);
      expect(row?.metadata).toMatchObject({ reason: 'UPLOAD_NOT_ALLOWED', mode: 'DOWNLOAD' });
    }
    expect(fs.existsSync(s.local(`${HOME}/a.txt`))).toBe(true);

    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'a.txt' });
    expect(t.status).toBe(200);
    const dl = await request(app).get(t.body.data.url).buffer(true).parse(binary);
    expect(dl.status).toBe(200);
    expect(dl.body.toString()).toBe('hello');
  });

  live('org kill switch: off means NONE everywhere, at request time, even for open sessions and issued tickets', async () => {
    const s = await openSession('FULL');
    await fsp.writeFile(s.local(`${HOME}/k.txt`), 'kill');
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'k.txt' });
    expect(t.status).toBe(200);

    await updateFileTransferSettings(org.id, { enabled: false });
    try {
      const ls = await auth(request(app).get(`${api(s)}/files`));
      expect(ls.body.error.code).toBe('FILE_TRANSFER_DISABLED');
      const dl = await request(app).get(t.body.data.url);
      expect(dl.status).toBe(403);
      expect(dl.body.error.code).toBe('FILE_TRANSFER_DISABLED');
      const sessions = await auth(request(app).get('/api/terminal/sessions'));
      const mine = sessions.body.data.sessions.find((x) => x.id === s.id);
      expect(mine.fileTransfer.mode).toBe('NONE');
    } finally {
      await updateFileTransferSettings(org.id, { enabled: true });
    }
    const sessions = await auth(request(app).get('/api/terminal/sessions'));
    expect(sessions.body.data.sessions.find((x) => x.id === s.id).fileTransfer).toEqual({
      mode: 'FULL',
      maxBytes: 10 * 1024 * MIB,
      chunkBytes: MIB,
    });
  });
});

// ---------------------------------------------------------------------------
// Browse and change
// ---------------------------------------------------------------------------

describe('browse, mkdir, rename, delete', () => {
  live('list: dirs first, case-insensitive names, symlink targets, part files hidden, home default', async () => {
    const s = await openSession('FULL');
    const h = s.local(HOME);
    await fsp.mkdir(path.join(h, 'zeta'));
    await fsp.mkdir(path.join(h, 'Alpha'));
    await fsp.writeFile(path.join(h, 'b.txt'), '12345');
    await fsp.writeFile(path.join(h, 'A.log'), '');
    await fsp.symlink('/etc/hosts', path.join(h, 'link'));
    await fsp.writeFile(path.join(h, '.big.iso.shellius-part-AAAAAAAAAAAAAAAAAAAAAA'), 'junk');
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    await fsp.utimes(path.join(h, '.big.iso.shellius-part-AAAAAAAAAAAAAAAAAAAAAA'), old, old);
    // Unknown upload but recent: could be someone's own file, left alone.
    await fsp.writeFile(path.join(h, '.mine.txt.shellius-part-BBBBBBBBBBBBBBBBBBBBBB'), 'mine');

    const res = await auth(request(app).get(`${api(s)}/files`));
    expect(res.status).toBe(200);
    const { data } = res.body;
    expect(data.path).toBe(HOME);
    expect(data.home).toBe(HOME);
    expect(data.parent).toBe('/home');
    expect(data.entries.map((e) => e.name)).toEqual(['Alpha', 'zeta', 'A.log', 'b.txt', 'link']);
    const b = data.entries.find((e) => e.name === 'b.txt');
    expect(b).toMatchObject({ path: `${HOME}/b.txt`, type: 'file', size: 5, linkTarget: null });
    expect(b.mode).toMatch(/^0[0-7]{3}$/);
    expect(new Date(b.mtime).toISOString()).toBe(b.mtime);
    expect(data.entries.find((e) => e.name === 'link')).toMatchObject({ type: 'symlink', linkTarget: '/etc/hosts' });

    // The stale part file (no Redis state, over a day old) is swept in the
    // background, and audited; the recent one is not. Poll: the sweep runs
    // after the listing has been answered.
    const [swept] = await waitForAudits({ orgId: org.id, action: 'session.file.delete', resourceId: s.id });
    expect(fs.existsSync(path.join(h, '.big.iso.shellius-part-AAAAAAAAAAAAAAAAAAAAAA'))).toBe(false);
    expect(fs.existsSync(path.join(h, '.mine.txt.shellius-part-BBBBBBBBBBBBBBBBBBBBBB'))).toBe(true);
    expect(swept.metadata).toMatchObject({
      path: `${HOME}/.big.iso.shellius-part-AAAAAAAAAAAAAAAAAAAAAA`,
      reason: 'STALE_PART_FILE',
      automatic: true,
      uploadId: 'AAAAAAAAAAAAAAAAAAAAAA',
    });

    const stat = await auth(request(app).get(`${api(s)}/files/stat`)).query({ path: '/home/tester/b.txt' });
    expect(stat.body.data.entry.size).toBe(5);
    const nf = await auth(request(app).get(`${api(s)}/files`)).query({ path: '/nope' });
    expect(nf.status).toBe(404);
    expect(nf.body.error.code).toBe('PATH_NOT_FOUND');
    const nd = await auth(request(app).get(`${api(s)}/files`)).query({ path: 'b.txt' });
    expect(nd.body.error.code).toBe('NOT_A_DIRECTORY');
  });

  live('unreadable folder → SFTP_PERMISSION_DENIED', async () => {
    const s = await openSession('FULL');
    const locked = s.local(`${HOME}/locked`);
    await fsp.mkdir(locked);
    await fsp.chmod(locked, 0o000);
    try {
      const res = await auth(request(app).get(`${api(s)}/files`)).query({ path: 'locked' });
      if (process.getuid?.() === 0) return; // root reads anything
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('SFTP_PERMISSION_DENIED');
    } finally {
      await fsp.chmod(locked, 0o755);
    }
  });

  live('mkdir, rename (no overwrite / overwrite), delete (NOT_EMPTY), all audited', async () => {
    const s = await openSession('FULL');
    const mk = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'newdir' });
    expect(mk.status).toBe(200);
    expect(mk.body.data.entry).toMatchObject({ path: `${HOME}/newdir`, type: 'dir' });
    const again = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'newdir' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_EXISTS');
    expect((await lastAudit('session.file.mkdir', s.id)).metadata).toMatchObject({ path: `${HOME}/newdir` });

    await fsp.writeFile(s.local(`${HOME}/one.txt`), '1');
    await fsp.writeFile(s.local(`${HOME}/two.txt`), '2');
    const clash = await auth(request(app).post(`${api(s)}/files/rename`)).send({ from: 'one.txt', to: 'two.txt' });
    expect(clash.status).toBe(409);
    expect(clash.body.error.code).toBe('ALREADY_EXISTS');
    const ow = await auth(request(app).post(`${api(s)}/files/rename`)).send({ from: 'one.txt', to: 'two.txt', overwrite: true });
    expect(ow.status).toBe(200);
    expect(await fsp.readFile(s.local(`${HOME}/two.txt`), 'utf8')).toBe('1');
    expect(s.sftp.calls).toContain('posix-rename');
    expect((await lastAudit('session.file.rename', s.id)).metadata).toMatchObject({ from: `${HOME}/one.txt`, to: `${HOME}/two.txt` });
    const mv = await auth(request(app).post(`${api(s)}/files/rename`)).send({ from: 'two.txt', to: 'newdir/moved.txt' });
    expect(mv.body.data.entry.path).toBe(`${HOME}/newdir/moved.txt`);

    const ne = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'newdir' });
    expect(ne.status).toBe(409);
    expect(ne.body.error.code).toBe('NOT_EMPTY');
    const del = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'newdir/moved.txt' });
    expect(del.body.data).toEqual({ path: `${HOME}/newdir/moved.txt` });
    const delDir = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'newdir' });
    expect(delDir.status).toBe(200);
    expect(fs.existsSync(s.local(`${HOME}/newdir`))).toBe(false);
    expect(await lastAudit('session.file.delete', s.id)).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Chunked uploads
// ---------------------------------------------------------------------------

describe('chunked uploads', () => {
  const data = crypto.randomBytes(2 * MIB + 12345); // 3 chunks of 1 MiB, 1 MiB, rest
  const chunks = [data.subarray(0, MIB), data.subarray(MIB, 2 * MIB), data.subarray(2 * MIB)];

  live('size cap and existing target are refused up front', async () => {
    const s = await openSession('FULL');
    await updateFileTransferSettings(org.id, { maxBytes: 1000 });
    try {
      const big = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'big.bin', size: 1001 });
      expect(big.status).toBe(413);
      expect(big.body.error.code).toBe('FILE_TOO_LARGE');
      expect((await lastAudit('session.file.upload.denied', s.id)).metadata).toMatchObject({ reason: 'FILE_TOO_LARGE', size: 1001 });
    } finally {
      await updateFileTransferSettings(org.id, { maxBytes: 10 * 1024 * MIB });
    }
    await fsp.writeFile(s.local(`${HOME}/exists.bin`), 'x');
    const ex = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'exists.bin', size: 3 });
    expect(ex.status).toBe(409);
    expect(ex.body.error.code).toBe('ALREADY_EXISTS');
    const dir = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'nodir/x.bin', size: 3 });
    expect(dir.body.error.code).toBe('PATH_NOT_FOUND');
  });

  live('out of order + duplicate chunks, size/hash mismatch, resume, incomplete complete, then success', async () => {
    const s = await openSession('FULL');
    const created = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'data.bin', size: data.length });
    expect(created.status).toBe(200);
    const { uploadId, chunkBytes, chunkCount, partPath } = created.body.data;
    expect({ chunkBytes, chunkCount }).toEqual({ chunkBytes: MIB, chunkCount: 3 });
    expect(partPath).toBe(`${HOME}/.data.bin.shellius-part-${uploadId}`);
    expect(fs.existsSync(s.local(partPath))).toBe(true);

    // Last chunk first.
    let res = await putChunk(s, uploadId, 2, chunks[2]);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ index: 2, received: 1 });

    // Wrong length (a short middle chunk) and wrong hash.
    res = await putChunk(s, uploadId, 0, chunks[0].subarray(0, 100));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('CHUNK_SIZE_MISMATCH');
    res = await putChunk(s, uploadId, 0, chunks[0], sha(Buffer.from('nope')));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('CHUNK_HASH_MISMATCH');
    expect((await lastAudit('session.file.upload.denied', s.id)).metadata).toMatchObject({ reason: 'CHUNK_HASH_MISMATCH', index: 0 });
    res = await putChunk(s, uploadId, 7, chunks[0]);
    expect(res.status).toBe(400);

    // Resume view: only chunk 2 arrived.
    res = await auth(request(app).get(`${api(s)}/files/uploads/${uploadId}`));
    expect(res.body.data).toEqual({ uploadId, path: `${HOME}/data.bin`, size: data.length, chunkBytes: MIB, chunkCount: 3, received: [2] });

    res = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'UPLOAD_INCOMPLETE', details: { missing: [0, 1] } });

    // Two in parallel, then a duplicate of one of them (idempotent: no rewrite).
    const [r0, r1] = await Promise.all([putChunk(s, uploadId, 0, chunks[0]), putChunk(s, uploadId, 1, chunks[1])]);
    expect([r0.status, r1.status]).toEqual([200, 200]);
    const writesBefore = s.sftp.calls.filter((c) => c === 'write').length;
    res = await putChunk(s, uploadId, 1, chunks[1]);
    expect(res.body.data).toEqual({ index: 1, received: 3 });
    expect(s.sftp.calls.filter((c) => c === 'write').length).toBe(writesBefore);

    // Another user can't see or finish it.
    const foreign = await auth(request(app).get(`${api(s)}/files/uploads/${uploadId}`), otherJwt);
    expect(foreign.status).toBe(403);

    res = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(res.status).toBe(200);
    const manifest = sha(Buffer.from(chunks.map(sha).join(''), 'utf8'));
    expect(res.body.data.manifestSha256).toBe(manifest);
    expect(res.body.data.entry).toMatchObject({ path: `${HOME}/data.bin`, size: data.length, type: 'file' });
    expect((await fsp.readFile(s.local(`${HOME}/data.bin`))).equals(data)).toBe(true);
    expect(fs.existsSync(s.local(partPath))).toBe(false);
    expect(await redis.exists(`ft:up:${uploadId}`, `ft:up:${uploadId}:c`)).toBe(0);

    const row = await lastAudit('session.file.upload', s.id);
    expect(row.metadata).toMatchObject({ path: `${HOME}/data.bin`, size: data.length, manifestSha256: manifest, chunkCount: 3 });
    const session = await prisma.session.findUnique({ where: { id: s.id } });
    expect(session.metadata.fileTransfers).toEqual([
      expect.objectContaining({ action: 'upload', path: `${HOME}/data.bin`, size: data.length }),
    ]);
    expect(s.markers).toEqual([`upload ${HOME}/data.bin (2.0 MB)`]);

    // State is gone after completion.
    res = await auth(request(app).get(`${api(s)}/files/uploads/${uploadId}`));
    expect(res.body.error.code).toBe('UPLOAD_NOT_FOUND');
  });

  live('a failed SFTP write leaves the chunk unreceived; the retry succeeds', async () => {
    const s = await openSession('FULL');
    const small = crypto.randomBytes(MIB + 10);
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'retry.bin', size: small.length });
    const { uploadId } = body.data;
    s.sftp.failWrites = 1;
    let res = await putChunk(s, uploadId, 0, small.subarray(0, MIB));
    expect(res.status).toBeGreaterThanOrEqual(400);
    res = await auth(request(app).get(`${api(s)}/files/uploads/${uploadId}`));
    expect(res.body.data.received).toEqual([]);
    expect((await putChunk(s, uploadId, 0, small.subarray(0, MIB))).status).toBe(200);
    expect((await putChunk(s, uploadId, 1, small.subarray(MIB))).status).toBe(200);
    res = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(res.status).toBe(200);
    expect((await fsp.readFile(s.local(`${HOME}/retry.bin`))).equals(small)).toBe(true);
  });

  live('overwrite replaces the target; without posix-rename it unlinks first', async () => {
    const s = await openSession('FULL', { posixRename: false });
    await fsp.writeFile(s.local(`${HOME}/ow.txt`), 'old');
    const buf = Buffer.from('new content');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'ow.txt', size: buf.length, overwrite: true });
    await putChunk(s, body.data.uploadId, 0, buf);
    const res = await auth(request(app).post(`${api(s)}/files/uploads/${body.data.uploadId}/complete`));
    expect(res.status).toBe(200);
    expect(await fsp.readFile(s.local(`${HOME}/ow.txt`), 'utf8')).toBe('new content');
    expect(s.sftp.calls).not.toContain('posix-rename');
  });

  live('zero-byte upload completes with zero chunks', async () => {
    const s = await openSession('FULL');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'empty.txt', size: 0 });
    expect(body.data.chunkCount).toBe(0);
    const res = await auth(request(app).post(`${api(s)}/files/uploads/${body.data.uploadId}/complete`));
    expect(res.status).toBe(200);
    expect(res.body.data.manifestSha256).toBe(sha(Buffer.alloc(0)));
    expect((await fsp.stat(s.local(`${HOME}/empty.txt`))).size).toBe(0);
  });

  live('abort deletes the part file and the Redis state', async () => {
    const s = await openSession('FULL');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'gone.bin', size: 10 });
    const { uploadId, partPath } = body.data;
    await putChunk(s, uploadId, 0, Buffer.alloc(10, 1));
    const res = await auth(request(app).delete(`${api(s)}/files/uploads/${uploadId}`));
    expect(res.body.data).toEqual({ uploadId });
    expect(fs.existsSync(s.local(partPath))).toBe(false);
    expect(await redis.exists(`ft:up:${uploadId}`, `ft:up:${uploadId}:c`)).toBe(0);
    const after = await putChunk(s, uploadId, 0, Buffer.alloc(10, 1));
    expect(after.status).toBe(404);
    expect(after.body.error.code).toBe('UPLOAD_NOT_FOUND');
  });

  live('an upload is bound to its session', async () => {
    const a = await openSession('FULL');
    const b = await openSession('FULL');
    const { body } = await auth(request(app).post(`${api(a)}/files/uploads`)).send({ path: 'bound.bin', size: 4 });
    const res = await putChunk(b, body.data.uploadId, 0, Buffer.from('abcd'));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('UPLOAD_NOT_FOUND');
  });

  live('more than 3 concurrent transfers on one session → 429', async () => {
    const s = await openSession('FULL');
    const owner = { userId: user.id, orgId: org.id };
    const ids = [];
    for (let i = 0; i < 4; i += 1) {
      const u = await sftpService.createUpload(s.id, owner, { path: `c${i}.bin`, size: i === 0 ? 2 * MIB : 10 });
      ids.push(u.uploadId);
    }
    const h = sha(Buffer.alloc(10));
    const held = [];
    for (let i = 0; i < 3; i += 1) held.push(await sftpService.beginChunk(s.id, owner, { uploadId: ids[i], index: 0, sha256: h }));
    // Another chunk of an upload already in flight shares its slot.
    const shared = await sftpService.beginChunk(s.id, owner, { uploadId: ids[0], index: 1, sha256: h });
    await expect(sftpService.beginChunk(s.id, owner, { uploadId: ids[3], index: 0, sha256: h })).rejects.toMatchObject({
      statusCode: 429,
      code: 'TOO_MANY_TRANSFERS',
    });
    const res = await putChunk(s, ids[3], 0, Buffer.alloc(10));
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('1');
    shared.release();
    held[1].release();
    expect((await putChunk(s, ids[3], 0, Buffer.alloc(10))).status).toBe(200);
    held[0].release();
    held[2].release();
  });

  live('session end deletes open part files, Redis state and tickets, and closes the channel', async () => {
    const s = await openSession('FULL');
    await fsp.writeFile(s.local(`${HOME}/f.txt`), 'f');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'half.bin', size: 2 * MIB });
    const { uploadId, partPath } = body.data;
    await putChunk(s, uploadId, 0, crypto.randomBytes(MIB));
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'f.txt' });

    await hub.end(s.id, 'expired');
    expect(fs.existsSync(s.local(partPath))).toBe(false);
    expect(await redis.exists(`ft:up:${uploadId}`, `ft:up:${uploadId}:c`, `ft:dl:${t.body.data.ticket}`)).toBe(0);
    expect(s.sftp.ended).toBe(true);
    const dl = await request(app).get(t.body.data.url);
    expect(dl.status).toBe(401);
    expect(dl.body.error.code).toBe('TICKET_INVALID');
  });
});

// ---------------------------------------------------------------------------
// Downloads
// ---------------------------------------------------------------------------

describe('downloads', () => {
  live('ticket: bound, reusable within its window, audited once, invalid when expired or forged', async () => {
    const s = await openSession('DOWNLOAD');
    const content = crypto.randomBytes(300 * 1024);
    await fsp.writeFile(s.local(`${HOME}/r.bin`), content);
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'r.bin' });
    expect(t.status).toBe(200);
    expect(t.body.data).toMatchObject({ size: content.length });
    expect(t.body.data.url).toBe(`/api/file-download?t=${t.body.data.ticket}`);
    expect(Buffer.from(t.body.data.ticket, 'base64url')).toHaveLength(32);
    expect(new Date(t.body.data.expiresAt).getTime() - Date.now()).toBeGreaterThan(9 * 60 * 1000);
    const ttl = await redis.ttl(`ft:dl:${t.body.data.ticket}`);
    expect(ttl).toBeGreaterThan(590);
    expect(ttl).toBeLessThanOrEqual(600);

    const full = await request(app).get(t.body.data.url).buffer(true).parse(binary);
    expect(full.status).toBe(200);
    expect(full.body.equals(content)).toBe(true);
    expect(full.headers).toMatchObject({
      'content-length': String(content.length),
      'accept-ranges': 'bytes',
      'content-type': 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });

    // Reuse (resume) with Range.
    const part = await request(app).get(t.body.data.url).set('Range', 'bytes=1000-1999').buffer(true).parse(binary);
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 1000-1999/${content.length}`);
    expect(part.headers['content-length']).toBe('1000');
    expect(part.body.equals(content.subarray(1000, 2000))).toBe(true);

    const suffix = await request(app).get(t.body.data.url).set('Range', 'bytes=-10').buffer(true).parse(binary);
    expect(suffix.status).toBe(206);
    expect(suffix.body.equals(content.subarray(content.length - 10))).toBe(true);
    const open = await request(app).get(t.body.data.url).set('Range', `bytes=${content.length - 5}-`).buffer(true).parse(binary);
    expect(open.body.equals(content.subarray(content.length - 5))).toBe(true);

    const bad = await request(app).get(t.body.data.url).set('Range', `bytes=${content.length}-`);
    expect(bad.status).toBe(416);
    expect(bad.headers['content-range']).toBe(`bytes */${content.length}`);

    // A stale If-Range means "the file changed": whole file, 200.
    const stale = await request(app).get(t.body.data.url).set('Range', 'bytes=0-9').set('If-Range', 'W/"other"').buffer(true).parse(binary);
    expect(stale.status).toBe(200);
    // Our ETag is weak, and If-Range needs a strong match (RFC 9110): it
    // never resumes on it. An exact Last-Modified does.
    expect(full.headers.etag.startsWith('W/')).toBe(true);
    const weak = await request(app).get(t.body.data.url).set('Range', 'bytes=0-9').set('If-Range', full.headers.etag).buffer(true).parse(binary);
    expect(weak.status).toBe(200);
    const fresh = await request(app).get(t.body.data.url).set('Range', 'bytes=0-9').set('If-Range', full.headers['last-modified']).buffer(true).parse(binary);
    expect(fresh.status).toBe(206);

    // Every whole-file GET is audited (full, stale If-Range, weak If-Range),
    // plus the first ranged one; the transfer is recorded once per ticket.
    const rows = await waitForAudits({ orgId: org.id, action: 'session.file.download', resourceId: s.id }, 4);
    expect(rows).toHaveLength(4);
    expect(rows.filter((r) => r.metadata.range)).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ path: `${HOME}/r.bin`, size: content.length, bytesSent: content.length });

    // Pinned to the first client address that redeemed it.
    const elsewhere = await request(app).get(t.body.data.url).set('X-Forwarded-For', '203.0.113.7');
    expect(elsewhere.status).toBe(401);
    expect(elsewhere.body.error.code).toBe('TICKET_INVALID');
    expect(await waitForTransfers(s.id)).toHaveLength(1);

    // Forged / expired.
    expect((await request(app).get('/api/file-download?t=abc')).body.error.code).toBe('TICKET_INVALID');
    expect((await request(app).get('/api/file-download')).status).toBe(401);
    await redis.pexpire(`ft:dl:${t.body.data.ticket}`, 1);
    await new Promise((r) => setTimeout(r, 20));
    const expired = await request(app).get(t.body.data.url);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('TICKET_INVALID');
  });

  live('ticket refusals: folder as file, file as zip, missing path', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.mkdir(s.local(`${HOME}/dir`));
    await fsp.writeFile(s.local(`${HOME}/f`), 'x');
    const a = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'dir' });
    expect(a.body.error.code).toBe('IS_A_DIRECTORY');
    const b = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'f', kind: 'zip' });
    expect(b.body.error.code).toBe('NOT_A_DIRECTORY');
    const c = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'missing' });
    expect(c.status).toBe(404);
  });

  live('Content-Disposition carries an ASCII fallback and the exact UTF-8 name', async () => {
    const s = await openSession('DOWNLOAD');
    const name = 'résumé "final" ☃.txt';
    await fsp.writeFile(s.local(`${HOME}/${name}`), 'cv');
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: name });
    const res = await request(app).get(t.body.data.url).buffer(true).parse(binary);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="r_sum_ _final_ _.txt"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22%20%E2%98%83.txt`
    );
    expect(sftpService.contentDisposition('a\r\nSet-Cookie: x')).toBe(
      `attachment; filename="a__Set-Cookie: x"; filename*=UTF-8''a%0D%0ASet-Cookie%3A%20x`
    );
  });

  live('folder → streamed zip: nested files, empty dirs, symlinks and unreadable files listed in _shellius_skipped.txt', async () => {
    const s = await openSession('DOWNLOAD');
    const base = s.local(`${HOME}/logs`);
    await fsp.mkdir(path.join(base, 'sub/deeper'), { recursive: true });
    await fsp.mkdir(path.join(base, 'empty'));
    await fsp.writeFile(path.join(base, 'a.log'), 'alpha\n'.repeat(1000));
    await fsp.writeFile(path.join(base, 'sub/b.log'), crypto.randomBytes(200 * 1024));
    await fsp.writeFile(path.join(base, 'sub/deeper/ünï.txt'), 'unicode');
    await fsp.symlink('/etc/passwd', path.join(base, 'passwd-link'));
    // A legal POSIX name that a zip reader would treat as "../evil.txt".
    await fsp.writeFile(path.join(base, '..\\evil.txt'), 'evil');
    await fsp.writeFile(path.join(base, 'secret.key'), 'nope');
    await fsp.chmod(path.join(base, 'secret.key'), 0o000);

    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'logs', kind: 'zip' });
    expect(t.status).toBe(200);
    expect(t.body.data.fileCount).toBe(5);
    const res = await request(app).get(t.body.data.url).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/zip');
    expect(res.headers['content-length']).toBeUndefined();
    expect(res.headers['content-disposition']).toContain('filename="logs.zip"');

    const zip = new AdmZip(res.body);
    const names = zip.getEntries().map((e) => e.entryName).sort();
    expect(names).toEqual(
      expect.arrayContaining(['logs/a.log', 'logs/sub/b.log', 'logs/sub/deeper/ünï.txt', 'logs/empty/', 'logs/.._evil.txt', 'logs/_shellius_skipped.txt'])
    );
    expect(names).not.toContain('logs/passwd-link');
    expect(zip.readAsText('logs/a.log')).toBe('alpha\n'.repeat(1000));
    expect(zip.readFile('logs/sub/b.log').equals(await fsp.readFile(path.join(base, 'sub/b.log')))).toBe(true);
    const skipped = zip.readAsText('logs/_shellius_skipped.txt');
    expect(skipped).toContain('passwd-link\tsymbolic link (not followed)');
    if (process.getuid?.() !== 0) {
      expect(skipped).toContain('secret.key\tnot readable (permission denied)');
      expect(names).not.toContain('logs/secret.key');
    }

    const row = (await waitForAudits({ orgId: org.id, action: 'session.file.download_zip', resourceId: s.id })).at(-1);
    expect(row.metadata).toMatchObject({ path: `${HOME}/logs`, fileCount: process.getuid?.() === 0 ? 5 : 4, skippedCount: process.getuid?.() === 0 ? 1 : 2 });
    await fsp.chmod(path.join(base, 'secret.key'), 0o600);
  });

  live('zip limits: refused at ticket time and, if they tighten later, before the first byte', async () => {
    const s = await openSession('DOWNLOAD');
    const base = s.local(`${HOME}/many`);
    await fsp.mkdir(base);
    for (let i = 0; i < 3; i += 1) await fsp.writeFile(path.join(base, `f${i}`), 'x'.repeat(100));

    await updateFileTransferSettings(org.id, { zipMaxFiles: 2 });
    try {
      const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'many', kind: 'zip' });
      expect(t.status).toBe(413);
      expect(t.body.error.code).toBe('ZIP_LIMIT_EXCEEDED');
      expect((await lastAudit('session.file.download_zip.denied', s.id)).metadata).toMatchObject({ reason: 'ZIP_LIMIT_EXCEEDED' });
    } finally {
      await updateFileTransferSettings(org.id, { zipMaxFiles: 50000 });
    }

    const ok = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'many', kind: 'zip' });
    expect(ok.status).toBe(200);
    await updateFileTransferSettings(org.id, { maxBytes: 250 });
    try {
      const res = await request(app).get(ok.body.data.url);
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('ZIP_LIMIT_EXCEEDED');
    } finally {
      await updateFileTransferSettings(org.id, { maxBytes: 10 * 1024 * MIB });
    }
  });
});

// ---------------------------------------------------------------------------
// Security hardening (2.2.0 review)
// ---------------------------------------------------------------------------

/** A Readable we feed by hand, to stand in for a slow request body. */
function manualBody() {
  const body = new PassThrough();
  return body;
}

describe('chunk uploads: bounded memory and in-flight caps (#2)', () => {
  live('the body is streamed into the part file, never buffered whole', async () => {
    const s = await openSession('FULL');
    const owner = { userId: user.id, orgId: org.id };
    const buf = crypto.randomBytes(MIB);
    const u = await sftpService.createUpload(s.id, owner, { path: 'stream.bin', size: buf.length });
    const chunk = await sftpService.beginChunk(s.id, owner, { uploadId: u.uploadId, index: 0, sha256: sha(buf) });
    const body = manualBody();
    const done = chunk.write(body);
    body.write(buf.subarray(0, 512 * 1024));
    // Half the body is already on the target before the rest has arrived.
    for (let i = 0; i < 500 && s.sftp.calls.filter((c) => c === 'write').length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(s.sftp.calls.filter((c) => c === 'write').length).toBeGreaterThan(0);
    body.end(buf.subarray(512 * 1024));
    expect(await done).toEqual({ index: 0, received: 1 });
    const res = await auth(request(app).post(`${api(s)}/files/uploads/${u.uploadId}/complete`));
    expect(res.status).toBe(200);
    expect((await fsp.readFile(s.local(`${HOME}/stream.bin`))).equals(buf)).toBe(true);
  });

  live('a body longer than the chunk (no Content-Length) is refused and not recorded', async () => {
    const s = await openSession('FULL');
    const owner = { userId: user.id, orgId: org.id };
    const u = await sftpService.createUpload(s.id, owner, { path: 'long.bin', size: 10 });
    const chunk = await sftpService.beginChunk(s.id, owner, { uploadId: u.uploadId, index: 0, sha256: sha(Buffer.alloc(10)) });
    await expect(chunk.write(Readable.from([Buffer.alloc(6), Buffer.alloc(6)]))).rejects.toMatchObject({ code: 'CHUNK_SIZE_MISMATCH' });
    expect((await sftpService.getUpload(s.id, owner, { uploadId: u.uploadId })).received).toEqual([]);
  });

  live('a wrong hash after streaming leaves the chunk unrecorded; the correct resend wins', async () => {
    const s = await openSession('FULL');
    const good = Buffer.alloc(100, 7);
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'h.bin', size: 100 });
    const bad = await putChunk(s, body.data.uploadId, 0, Buffer.alloc(100, 9), sha(good));
    expect(bad.status).toBe(422);
    expect((await auth(request(app).get(`${api(s)}/files/uploads/${body.data.uploadId}`))).body.data.received).toEqual([]);
    expect((await putChunk(s, body.data.uploadId, 0, good)).status).toBe(200);
    expect((await auth(request(app).post(`${api(s)}/files/uploads/${body.data.uploadId}/complete`))).status).toBe(200);
    expect((await fsp.readFile(s.local(`${HOME}/h.bin`))).equals(good)).toBe(true);
  });

  live('caps: same index twice, >4 chunks of one upload, >8 chunks per user — 429 before the body', async () => {
    const owner = { userId: user.id, orgId: org.id };
    const a = await openSession('FULL');
    const b = await openSession('FULL');
    const h = sha(Buffer.from('x'));
    const big = await sftpService.createUpload(a.id, owner, { path: 'big.bin', size: 10 * MIB });
    const held = [];
    held.push(await sftpService.beginChunk(a.id, owner, { uploadId: big.uploadId, index: 0, sha256: h }));
    await expect(sftpService.beginChunk(a.id, owner, { uploadId: big.uploadId, index: 0, sha256: h })).rejects.toMatchObject({
      statusCode: 429,
      code: 'CHUNK_IN_PROGRESS',
    });
    for (let i = 1; i < 4; i += 1) held.push(await sftpService.beginChunk(a.id, owner, { uploadId: big.uploadId, index: i, sha256: h }));
    await expect(sftpService.beginChunk(a.id, owner, { uploadId: big.uploadId, index: 4, sha256: h })).rejects.toMatchObject({
      statusCode: 429,
      code: 'TOO_MANY_TRANSFERS',
    });
    // Per user, across sessions: 4 held on a, 4 more on b, the 9th refused.
    const other1 = await sftpService.createUpload(b.id, owner, { path: 'o1.bin', size: 10 * MIB });
    for (let i = 0; i < 4; i += 1) held.push(await sftpService.beginChunk(b.id, owner, { uploadId: other1.uploadId, index: i, sha256: h }));
    const other2 = await sftpService.createUpload(b.id, owner, { path: 'o2.bin', size: 10 });
    await expect(sftpService.beginChunk(b.id, owner, { uploadId: other2.uploadId, index: 0, sha256: h })).rejects.toMatchObject({
      statusCode: 429,
      code: 'TOO_MANY_TRANSFERS',
    });
    // Over HTTP the refusal carries Retry-After and costs no body read.
    const writesBefore = b.sftp.calls.filter((c) => c === 'write').length;
    const res = await putChunk(b, other2.uploadId, 0, Buffer.alloc(10));
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('1');
    expect(b.sftp.calls.filter((c) => c === 'write').length).toBe(writesBefore);
    for (const c of held) c.release();
    expect(sftpService.__testing.userChunksInFlight.get(user.id)).toBeUndefined();
    expect((await putChunk(b, other2.uploadId, 0, Buffer.alloc(10))).status).toBe(200);
  });

  live('a declared Content-Length that is not the chunk size is refused', async () => {
    const s = await openSession('FULL');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'cl.bin', size: 10 });
    const res = await putChunk(s, body.data.uploadId, 0, Buffer.alloc(11));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('CHUNK_SIZE_MISMATCH');
    expect(sftpService.__testing.userChunksInFlight.get(user.id)).toBeUndefined();
  });
});

describe('manifest vs file: first hash wins, one completion at a time (#6)', () => {
  live('a chunk already received cannot be rewritten with other bytes', async () => {
    const s = await openSession('FULL');
    const good = Buffer.from('0123456789');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'fw.bin', size: 10 });
    const { uploadId } = body.data;
    expect((await putChunk(s, uploadId, 0, good)).status).toBe(200);
    const evil = await putChunk(s, uploadId, 0, Buffer.from('xxxxxxxxxx'));
    expect(evil.status).toBe(409);
    expect(evil.body.error.code).toBe('CHUNK_CONFLICT');
    expect((await lastAudit('session.file.upload.denied', s.id)).metadata).toMatchObject({ reason: 'CHUNK_CONFLICT', index: 0 });
    // The same bytes again are still an idempotent 200.
    expect((await putChunk(s, uploadId, 0, good)).status).toBe(200);
    const done = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(done.body.data.manifestSha256).toBe(sha(Buffer.from(sha(good), 'utf8')));
    expect(await fsp.readFile(s.local(`${HOME}/fw.bin`), 'utf8')).toBe('0123456789');
  });

  live('while completing, chunks and a second complete are refused; a failed complete lifts it', async () => {
    const s = await openSession('FULL');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'cmp.bin', size: MIB + 10 });
    const { uploadId } = body.data;
    // Incomplete: refused, and the flag does not stick.
    const early = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(early.body.error.code).toBe('UPLOAD_INCOMPLETE');
    expect(await redis.hget(`ft:up:${uploadId}`, 'completing')).toBeNull();
    expect((await putChunk(s, uploadId, 0, Buffer.alloc(MIB, 1))).status).toBe(200);

    await redis.hset(`ft:up:${uploadId}`, 'completing', '1');
    const blocked = await putChunk(s, uploadId, 1, Buffer.alloc(10, 2));
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('UPLOAD_COMPLETING');
    const twice = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(twice.body.error.code).toBe('UPLOAD_COMPLETING');
    await redis.hdel(`ft:up:${uploadId}`, 'completing');

    expect((await putChunk(s, uploadId, 1, Buffer.alloc(10, 2))).status).toBe(200);
    const [r1, r2] = await Promise.all([
      auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`)),
      auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`)),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(200);
    expect([404, 409]).toContain(statuses[1]);
    expect((await fsp.stat(s.local(`${HOME}/cmp.bin`))).size).toBe(MIB + 10);
  });
});

describe('part files: exclusive create, no symlink swaps, session-end races (#9)', () => {
  live('the part file is created exclusively and written through the handle opened then', async () => {
    const s = await openSession('FULL');
    const victim = s.local(`${HOME}/victim.txt`);
    await fsp.writeFile(victim, 'precious');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'swap.bin', size: 8 });
    const { uploadId, partPath } = body.data;
    // Someone with write access to the folder swaps the part file for a link.
    await fsp.unlink(s.local(partPath));
    await fsp.symlink(victim, s.local(partPath));
    expect((await putChunk(s, uploadId, 0, Buffer.from('OVERWRIT'))).status).toBe(200);
    expect(await fsp.readFile(victim, 'utf8')).toBe('precious');
    const res = await auth(request(app).post(`${api(s)}/files/uploads/${uploadId}/complete`));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('UPLOAD_NOT_FOUND');
    expect(await fsp.readFile(victim, 'utf8')).toBe('precious');
    expect(fs.existsSync(s.local(`${HOME}/swap.bin`))).toBe(false);
  });

  live('if the handle must be reopened, a part file that became a symlink is refused', async () => {
    const s = await openSession('FULL');
    const victim = s.local(`${HOME}/victim2.txt`);
    await fsp.writeFile(victim, 'precious');
    const { body } = await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'swap2.bin', size: 8 });
    const { uploadId, partPath } = body.data;
    const live = sftpService.__testing.states.get(s.id).uploads.get(uploadId);
    live.handleSftp = {}; // as if the SFTP channel had been reopened
    await fsp.unlink(s.local(partPath));
    await fsp.symlink(victim, s.local(partPath));
    const res = await putChunk(s, uploadId, 0, Buffer.from('OVERWRIT'));
    expect(res.status).toBe(409);
    expect(await fsp.readFile(victim, 'utf8')).toBe('precious');
  });

  live('a chunk still streaming when the session ends stops and records nothing', async () => {
    const s = await openSession('FULL');
    const owner = { userId: user.id, orgId: org.id };
    const buf = crypto.randomBytes(MIB);
    const u = await sftpService.createUpload(s.id, owner, { path: 'end.bin', size: buf.length });
    const chunk = await sftpService.beginChunk(s.id, owner, { uploadId: u.uploadId, index: 0, sha256: sha(buf) });
    const body = manualBody();
    const done = chunk.write(body);
    body.write(buf.subarray(0, 300 * 1024));
    // End the session only once part of the body has reached the target.
    for (let i = 0; i < 500 && s.sftp.calls.filter((c) => c === 'write').length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await hub.end(s.id, 'expired');
    body.end(buf.subarray(300 * 1024));
    await expect(done).rejects.toBeTruthy();
    expect(await redis.exists(`ft:up:${u.uploadId}:c`)).toBe(0);
    expect(fs.existsSync(s.local(u.partPath))).toBe(false);
    expect(sftpService.__testing.userChunksInFlight.get(user.id)).toBeUndefined();
  });

  live('expired tickets are forgotten in memory', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.writeFile(s.local(`${HOME}/p.txt`), 'p');
    const t1 = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'p.txt' });
    const st = sftpService.__testing.states.get(s.id);
    st.tickets.set(t1.body.data.ticket, Date.now() - 1);
    await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'p.txt' });
    expect(st.tickets.has(t1.body.data.ticket)).toBe(false);
    expect(st.tickets.size).toBe(1);
  });
});

describe('zip pre-walk is bounded and gated (#3)', () => {
  live('caps on entries visited and on depth; symlinks never descended even if listed as folders', async () => {
    const root = await makeRemoteRoot(HOME);
    const sftp = new FakeSftp(root, { home: HOME });
    const base = path.join(root, HOME, 'tree');
    await fsp.mkdir(base);
    for (let i = 0; i < 30; i += 1) await fsp.mkdir(path.join(base, `d${i}`));
    const { walkTree } = sftpService.__testing;
    await expect(walkTree(sftp, `${HOME}/tree`, { maxFiles: 100, maxBytes: 1e9, maxEntries: 20 })).rejects.toMatchObject({
      code: 'ZIP_LIMIT_EXCEEDED',
    });
    await fsp.mkdir(path.join(base, 'a/b/c/d/e'), { recursive: true });
    await expect(walkTree(sftp, `${HOME}/tree`, { maxFiles: 100, maxBytes: 1e9, maxDepth: 3 })).rejects.toMatchObject({
      code: 'ZIP_LIMIT_EXCEEDED',
    });

    // A listing that claims a link is a folder (as a stat-ing server might).
    const loop = path.join(root, HOME, 'loop');
    await fsp.mkdir(loop);
    await fsp.writeFile(path.join(loop, 'f.txt'), 'f');
    await fsp.symlink(loop, path.join(loop, 'again'));
    const lying = new FakeSftp(root, { home: HOME });
    const realReaddir = lying.readdir.bind(lying);
    lying.readdir = (p, cb) =>
      realReaddir(p, (err, items) => {
        if (err) return cb(err);
        cb(undefined, items.map((it) => (it.filename === 'again' ? { ...it, attrs: { ...it.attrs, mode: 0o040755 } } : it)));
      });
    const walk = await walkTree(lying, `${HOME}/loop`, { maxFiles: 100, maxBytes: 1e9 });
    expect(walk.files.map((f) => f.rel)).toEqual(['f.txt']);
    expect(walk.skipped).toEqual([{ path: 'again', reason: 'symbolic link (not followed)' }]);
    await fsp.rm(root, { recursive: true, force: true });
  });

  live('the walk takes a transfer slot, and the download reuses the walk done at ticket time', async () => {
    const s = await openSession('DOWNLOAD');
    const base = s.local(`${HOME}/z`);
    await fsp.mkdir(path.join(base, 'sub'), { recursive: true });
    await fsp.writeFile(path.join(base, 'sub/a.txt'), 'a');
    await auth(request(app).get(`${api(s)}/files`)); // opens the session's file state
    const st = () => sftpService.__testing.states.get(s.id);

    // All three slots busy: a zip ticket can't start walking.
    const keys = [Symbol('a'), Symbol('b'), Symbol('c')];
    for (const k of keys) st().active.set(k, 1);
    const busy = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'z', kind: 'zip' });
    expect(busy.status).toBe(429);
    expect(busy.body.error.code).toBe('TOO_MANY_TRANSFERS');
    for (const k of keys) st().active.delete(k);

    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'z', kind: 'zip' });
    expect(t.status).toBe(200);
    const readdirs = s.sftp.calls.filter((c) => c === 'readdir').length;
    const res = await request(app).get(t.body.data.url).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(new AdmZip(res.body).readAsText('z/sub/a.txt')).toBe('a');
    expect(s.sftp.calls.filter((c) => c === 'readdir').length).toBe(readdirs);
    // Each zip GET is a whole download: audited every time.
    await request(app).get(t.body.data.url).buffer(true).parse(binary);
    const rows = await waitForAudits({ orgId: org.id, action: 'session.file.download_zip', resourceId: s.id }, 2);
    expect(rows).toHaveLength(2);
    expect(await waitForTransfers(s.id)).toHaveLength(1);
  });

  live('download-ticket is rate limited per user', async () => {
    const third = await createTestUser(org.id, { role: 'member', name: 'Ticket Hammer' });
    const thirdJwt = generateAccessToken({ userId: third.id, orgId: org.id });
    const s = await openSession('DOWNLOAD', { owner: third });
    await fsp.writeFile(s.local(`${HOME}/x.txt`), 'x');
    let last;
    for (let i = 0; i < 61; i += 1) {
      last = await auth(request(app).post(`${api(s)}/files/download-ticket`), thirdJwt).send({ path: 'x.txt' });
    }
    expect(last.status).toBe(429);
    expect(last.headers['retry-after']).toBeDefined();
  }, 30000);
});

describe('download limits and audit at serve time (#4, INFO)', () => {
  live('a file that grew past the size cap after the ticket is refused at download', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.writeFile(s.local(`${HOME}/grow.log`), 'x'.repeat(100));
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'grow.log' });
    expect(t.status).toBe(200);
    await updateFileTransferSettings(org.id, { maxBytes: 50 });
    try {
      const res = await request(app).get(t.body.data.url);
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('FILE_TOO_LARGE');
      expect((await lastAudit('session.file.download.denied', s.id)).metadata).toMatchObject({ reason: 'FILE_TOO_LARGE' });
    } finally {
      await updateFileTransferSettings(org.id, { maxBytes: 10 * 1024 * MIB });
    }
  });

  test('ifRangeMatches: strong comparison for tags, exact match for dates', () => {
    const v = { etag: 'W/"10-20"', lastModified: 'Mon, 21 Dec 2026 10:00:00 GMT' };
    expect(sftpService.ifRangeMatches(undefined, v)).toBe(true);
    expect(sftpService.ifRangeMatches('W/"10-20"', v)).toBe(false);
    expect(sftpService.ifRangeMatches('"10-20"', v)).toBe(false);
    expect(sftpService.ifRangeMatches('Mon, 21 Dec 2026 10:00:00 GMT', v)).toBe(true);
    expect(sftpService.ifRangeMatches('Mon, 21 Dec 2026 10:00:01 GMT', v)).toBe(false);
    expect(sftpService.ifRangeMatches('"abc"', { etag: '"abc"', lastModified: null })).toBe(true);
  });
});

describe('target refusals are audited as .denied (#10)', () => {
  live('ALREADY_EXISTS, NOT_EMPTY, IS_A_DIRECTORY and permission denied', async () => {
    const s = await openSession('FULL');
    await fsp.mkdir(s.local(`${HOME}/full/inner`), { recursive: true });
    await fsp.writeFile(s.local(`${HOME}/f.txt`), 'f');

    await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'full' });
    expect((await lastAudit('session.file.mkdir.denied', s.id)).metadata).toMatchObject({ reason: 'ALREADY_EXISTS', path: `${HOME}/full` });
    await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'full' });
    expect((await lastAudit('session.file.delete.denied', s.id)).metadata).toMatchObject({ reason: 'NOT_EMPTY', path: `${HOME}/full` });
    await auth(request(app).post(`${api(s)}/files/rename`)).send({ from: 'f.txt', to: 'full', overwrite: true });
    expect((await lastAudit('session.file.rename.denied', s.id)).metadata).toMatchObject({ reason: 'IS_A_DIRECTORY' });
    await auth(request(app).post(`${api(s)}/files/uploads`)).send({ path: 'f.txt', size: 1 });
    expect((await lastAudit('session.file.upload.denied', s.id)).metadata).toMatchObject({ reason: 'ALREADY_EXISTS', path: `${HOME}/f.txt` });

    if (process.getuid?.() === 0) return; // root ignores permissions
    await fsp.chmod(s.local(`${HOME}/full`), 0o500);
    try {
      const res = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'full/inner' });
      expect(res.body.error.code).toBe('SFTP_PERMISSION_DENIED');
      expect((await lastAudit('session.file.delete.denied', s.id)).metadata).toMatchObject({ reason: 'SFTP_PERMISSION_DENIED' });
    } finally {
      await fsp.chmod(s.local(`${HOME}/full`), 0o755);
    }
  });

  live('mutations are rate limited per user', async () => {
    const fourth = await createTestUser(org.id, { role: 'member', name: 'Mkdir Hammer' });
    const fourthJwt = generateAccessToken({ userId: fourth.id, orgId: org.id });
    const s = await openSession('FULL', { owner: fourth });
    let last;
    for (let i = 0; i < 121; i += 1) {
      last = await auth(request(app).post(`${api(s)}/files/mkdir`), fourthJwt).send({ path: `m${i}` });
    }
    expect(last.status).toBe(429);
  }, 60000);
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('parseRange', () => {
  test.each([
    [undefined, 100, null],
    ['bytes=0-9', 100, { start: 0, end: 9 }],
    ['bytes=90-', 100, { start: 90, end: 99 }],
    ['bytes=90-500', 100, { start: 90, end: 99 }],
    ['bytes=-10', 100, { start: 90, end: 99 }],
    ['bytes=-500', 100, { start: 0, end: 99 }],
    ['bytes=100-', 100, 'unsatisfiable'],
    ['bytes=-0', 100, 'unsatisfiable'],
    ['bytes=0-', 0, 'unsatisfiable'],
    ['bytes=5-1', 100, null],
    ['bytes=0-1,5-9', 100, null],
    ['items=0-1', 100, null],
  ])('%s of %i → %o', (header, size, expected) => {
    expect(sftpService.parseRange(header, size)).toEqual(expected);
  });
});

describe('manifestHash', () => {
  test('is sha256 over the concatenated lowercase hex chunk hashes', () => {
    const hashes = [sha(Buffer.from('a')), sha(Buffer.from('b'))];
    expect(sftpService.manifestHash(hashes)).toBe(sha(Buffer.from(hashes[0] + hashes[1])));
  });
});
