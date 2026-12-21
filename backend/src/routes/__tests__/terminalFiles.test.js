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

    // The stale part file (no Redis state) is swept in the background.
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(path.join(h, '.big.iso.shellius-part-AAAAAAAAAAAAAAAAAAAAAA'))).toBe(false);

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
      const u = await sftpService.createUpload(s.id, owner, { path: `c${i}.bin`, size: 10 });
      ids.push(u.uploadId);
    }
    const held = [];
    for (let i = 0; i < 3; i += 1) held.push(await sftpService.beginChunk(s.id, owner, { uploadId: ids[i], index: 0 }));
    // A second chunk of an upload already in flight shares its slot.
    const shared = await sftpService.beginChunk(s.id, owner, { uploadId: ids[0], index: 0 });
    await expect(sftpService.beginChunk(s.id, owner, { uploadId: ids[3], index: 0 })).rejects.toMatchObject({
      statusCode: 429,
      code: 'TOO_MANY_TRANSFERS',
    });
    const res = await putChunk(s, ids[3], 0, Buffer.alloc(10));
    expect(res.status).toBe(429);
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
    const fresh = await request(app).get(t.body.data.url).set('Range', 'bytes=0-9').set('If-Range', full.headers.etag).buffer(true).parse(binary);
    expect(fresh.status).toBe(206);

    // Audited once per ticket, with bytesSent; transfer recorded once.
    await new Promise((r) => setTimeout(r, 50));
    const rows = await prisma.auditLog.findMany({ where: { orgId: org.id, action: 'session.file.download', resourceId: s.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({ path: `${HOME}/r.bin`, size: content.length, bytesSent: content.length });
    const session = await prisma.session.findUnique({ where: { id: s.id } });
    expect(session.metadata.fileTransfers).toHaveLength(1);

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

    await new Promise((r) => setTimeout(r, 50));
    const row = await lastAudit('session.file.download_zip', s.id);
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
