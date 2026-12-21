/**
 * Security review #2 — Files API hardening over the fake SFTP backend
 * (services/__tests__/fakeSftp.js), end to end over HTTP like
 * terminalFiles.test.js:
 *
 *   2. transfer slots are capped per user across sessions; a download or zip
 *      whose client stops reading is cut off after the stall timeout, so it
 *      neither holds a slot nor keeps its session "busy"
 *   3. recursive delete: a folder swapped for a link mid-delete stops it
 *      (TREE_CHANGED) before anything outside the tree is touched; a tree
 *      with a folder other users can write to is refused (UNSAFE_TREE)
 *   4. drag tickets (purpose "drag"): file only, 60 s, one redemption, own
 *      rate limit
 *   INFO: a batch recursive delete shares one zipMaxFiles budget
 *
 * Skips without a live Postgres + Redis.
 */

import http from 'http';
import fsp from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import express from 'express';
import request from 'supertest';

import prisma from '../../config/db.js';
import redis from '../../config/redis.js';
import terminalRouter from '../terminal.js';
import fileDownloadRouter from '../fileDownload.js';
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import * as hub from '../../services/terminalHub.js';
import * as sessionService from '../../services/sessionService.js';
import * as sftpService from '../../services/sftpService.js';
import { updateFileTransferSettings } from '../../services/orgService.js';
import { FakeSftp, FakeClient, makeRemoteRoot } from '../../services/__tests__/fakeSftp.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from '../../services/__tests__/testDbHelper.js';

hub.stopExpiryWatcher();

const MIB = 1024 * 1024;
const HOME = '/home/tester';

function buildApp() {
  const app = express();
  app.set('trust proxy', true);
  app.use('/api/file-download', fileDownloadRouter);
  app.use(express.json());
  app.use('/api/terminal', terminalRouter);
  app.use(errorHandler);
  return app;
}

let reachable = false;
let org;
let user;
let jwt;
const app = buildApp();
const opened = [];

async function openSession(mode, { owner = user, kind = 'files' } = {}) {
  const root = await makeRemoteRoot(HOME);
  const sftp = new FakeSftp(root, { home: HOME });
  const client = new FakeClient(sftp);
  const row = await sessionService.create({
    orgId: org.id,
    userId: owner.id,
    sessionType: 'SFTP',
    authMethod: 'quick_connect',
    targetHost: '10.0.0.9',
    targetPort: 22,
    targetUser: 'tester',
    metadata: { kind },
  });
  hub.create({
    kind,
    id: row.id,
    orgId: org.id,
    userId: owner.id,
    client,
    stream: null,
    rows: 0,
    cols: 0,
    recordingWriter: null,
    meta: { targetHost: '10.0.0.9', targetPort: 22, targetUser: 'tester', authMethod: 'quick_connect', serverId: null },
    fileTransfer: { mode, maxBytes: 10 * 1024 * MIB, chunkBytes: MIB },
  });
  const s = { id: row.id, root, sftp, client, local: (p) => path.join(root, p) };
  opened.push(s);
  return s;
}

const api = (s) => `/api/terminal/sessions/${s.id}`;
const auth = (r, token = jwt) => r.set('Authorization', `Bearer ${token}`);
const owner = () => ({ userId: user.id, orgId: org.id });

const live = (name, fn, timeout) =>
  test(
    name,
    async () => {
      if (!reachable) return;
      await fn();
    },
    timeout
  );

beforeAll(async () => {
  reachable = await dbReachable();
  if (!reachable) {
    console.warn('[skip] filesSecurityReview2: no live DB');
    return;
  }
  org = await createTestOrg();
  user = await createTestUser(org.id, { role: 'member', name: 'Review Two' });
  jwt = generateAccessToken({ userId: user.id, orgId: org.id });
  await updateFileTransferSettings(org.id, { chunkBytes: MIB });
});

afterAll(async () => {
  sftpService.__testing.setTransferStallMs(null);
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

// ---------------------------------------------------------------------------
// Finding 2 — per-user transfer slots, stalled downloads
// ---------------------------------------------------------------------------

describe('transfer slots per user and stalled downloads (finding 2)', () => {
  live('slots are capped per user across sessions, and freed again', async () => {
    const a = await openSession('FULL');
    const b = await openSession('FULL');
    const c = await openSession('FULL');
    const h = crypto.createHash('sha256').update(Buffer.alloc(10)).digest('hex');
    const held = [];
    for (const s of [a, b]) {
      for (let i = 0; i < 3; i += 1) {
        const u = await sftpService.createUpload(s.id, owner(), { path: `p${i}.bin`, size: 10 });
        held.push(await sftpService.beginChunk(s.id, owner(), { uploadId: u.uploadId, index: 0, sha256: h }));
      }
    }
    expect(sftpService.__testing.userSlots.get(user.id)).toBe(sftpService.MAX_CONCURRENT_TRANSFERS_PER_USER);
    // Session c has all 3 of its own slots free, but the user has none left.
    const u = await sftpService.createUpload(c.id, owner(), { path: 'q.bin', size: 10 });
    await expect(sftpService.beginChunk(c.id, owner(), { uploadId: u.uploadId, index: 0, sha256: h })).rejects.toMatchObject({
      statusCode: 429,
      code: 'TOO_MANY_TRANSFERS',
      details: { scope: 'user' },
    });
    held[0].release();
    const ok = await sftpService.beginChunk(c.id, owner(), { uploadId: u.uploadId, index: 0, sha256: h });
    ok.release();
    for (const x of held) x.release();
    expect(sftpService.__testing.userSlots.has(user.id)).toBe(false);
  });

  live('a download whose client stops reading is closed after the stall timeout; its slot is freed', async () => {
    sftpService.__testing.setTransferStallMs(300);
    const s = await openSession('DOWNLOAD');
    await fsp.writeFile(s.local(`${HOME}/big.bin`), crypto.randomBytes(16 * MIB));
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'big.bin' });
    expect(t.status).toBe(200);

    const server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      let clientReq;
      const status = await new Promise((resolve) => {
        clientReq = http.get(`http://127.0.0.1:${server.address().port}${t.body.data.url}`, (res) => {
          res.pause(); // never read: backpressure all the way to the SFTP reader
          resolve(res.statusCode);
        });
        clientReq.on('error', () => {});
      });
      expect(status).toBe(200);
      // A paused client notices nothing; the server side is what matters:
      // the transfer is closed and its slot given back. (No fixed sleep before
      // this check: on a slow runner it could outlast the 300 ms stall.)
      expect(sftpService.__testing.states.get(s.id).active.size).toBe(1);
      for (let i = 0; i < 200 && sftpService.__testing.states.get(s.id)?.active.size; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      clientReq.destroy();
      expect(sftpService.__testing.states.get(s.id).active.size).toBe(0);
      let row;
      for (let i = 0; i < 250 && !row; i += 1) {
        row = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'session.file.download', resourceId: s.id } });
        if (!row) await new Promise((r) => setTimeout(r, 20));
      }
      expect(row.metadata).toMatchObject({ stalled: true });
      expect(row.metadata.bytesSent).toBeLessThan(16 * MIB);
    } finally {
      sftpService.__testing.setTransferStallMs(null);
      await new Promise((r) => server.close(r));
    }
  }, 20000);
});

// ---------------------------------------------------------------------------
// Finding 3 — recursive delete vs folder swaps; INFO — batch budget
// ---------------------------------------------------------------------------

describe('recursive delete (finding 3, INFO batch budget)', () => {
  const exists = (p) => fsp.lstat(p).then(() => true, () => false);

  async function tree(s) {
    // t/a/b/{f1,f2,f3}; victim/{f1,f2,f3} is "outside" (stands for /etc).
    await fsp.mkdir(s.local(`${HOME}/t/a/b`), { recursive: true });
    await fsp.mkdir(s.local(`${HOME}/victim`), { recursive: true });
    for (const f of ['f1', 'f2', 'f3']) {
      await fsp.writeFile(s.local(`${HOME}/t/a/b/${f}`), f);
      await fsp.writeFile(s.local(`${HOME}/victim/${f}`), 'precious');
    }
  }

  live('a folder swapped for a link mid-delete stops it (TREE_CHANGED); nothing outside is touched', async () => {
    const s = await openSession('FULL');
    await tree(s);
    // Swap t/a/b for a link to victim right after its first file is gone:
    // the next unlink by path would land in victim.
    s.sftp.afterHooks.unlink = async (p) => {
      if (p !== `${HOME}/t/a/b/f1`) return;
      await fsp.rename(s.local(`${HOME}/t/a/b`), s.local(`${HOME}/t/a/b.moved`));
      await fsp.symlink(s.local(`${HOME}/victim`), s.local(`${HOME}/t/a/b`));
    };
    const res = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 't', recursive: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('TREE_CHANGED');
    for (const f of ['f1', 'f2', 'f3']) expect(await exists(s.local(`${HOME}/victim/${f}`))).toBe(true);
    const partial = await prisma.auditLog.findFirst({
      where: { orgId: org.id, action: 'session.file.delete', resourceId: s.id },
      orderBy: { createdAt: 'desc' },
    });
    expect(partial.metadata).toMatchObject({ partial: true, fileCount: 1 });
    const denied = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'session.file.delete.denied', resourceId: s.id } });
    expect(denied.metadata).toMatchObject({ reason: 'TREE_CHANGED' });
  });

  live('a swapped ancestor is caught before the rmdir pass too', async () => {
    const s = await openSession('FULL');
    await tree(s);
    // Once b's files are gone, swap a (b's parent) for a link to a folder
    // holding an empty "b": the rmdir of t/a/b would remove victim/b.
    await fsp.mkdir(s.local(`${HOME}/victim/b`));
    s.sftp.afterHooks.unlink = async (p) => {
      if (p !== `${HOME}/t/a/b/f3`) return;
      await fsp.rename(s.local(`${HOME}/t/a`), s.local(`${HOME}/t/a.moved`));
      await fsp.symlink(s.local(`${HOME}/victim`), s.local(`${HOME}/t/a`));
    };
    const res = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 't', recursive: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('TREE_CHANGED');
    expect(await exists(s.local(`${HOME}/victim/b`))).toBe(true);
  });

  live('a folder others can write to, owned by someone else → UNSAFE_TREE, nothing deleted', async () => {
    const s = await openSession('FULL');
    await tree(s);
    const me = (await fsp.lstat(s.local(HOME))).uid;
    s.sftp.attrsFor = (p, a) => (p === `${HOME}/t/a` ? { ...a, mode: 0o40777, uid: me + 1 } : a);
    const res = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 't', recursive: true });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('UNSAFE_TREE');
    expect(res.body.error.message).toMatch(/other users/);
    expect(await exists(s.local(`${HOME}/t/a/b/f1`))).toBe(true);

    // Group/world-writable but the login user's own: fine.
    s.sftp.attrsFor = (p, a) => (p === `${HOME}/t/a` ? { ...a, mode: 0o40777 } : a);
    const ok = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 't', recursive: true });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ fileCount: 3, dirCount: 3 });
    expect(await exists(s.local(`${HOME}/t`))).toBe(false);

    // Owned by someone else but not writable by others: fine too (the rule).
    await tree(s);
    s.sftp.attrsFor = (p, a) => (p === `${HOME}/t/a` ? { ...a, mode: 0o40755, uid: me + 1 } : a);
    expect((await auth(request(app).delete(`${api(s)}/files`)).query({ path: 't', recursive: true })).status).toBe(200);
  });

  live('batch: one zipMaxFiles budget across items → 413 DELETE_LIMIT_EXCEEDED, nothing deleted', async () => {
    await updateFileTransferSettings(org.id, { zipMaxFiles: 5 });
    try {
      const s = await openSession('FULL');
      for (const d of ['one', 'two']) {
        await fsp.mkdir(s.local(`${HOME}/${d}`), { recursive: true });
        for (let i = 0; i < 3; i += 1) await fsp.writeFile(s.local(`${HOME}/${d}/f${i}`), 'x');
      }
      // Each folder alone fits (3 ≤ 5); together they don't (6 > 5).
      const res = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['one', 'two'], recursive: true });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('DELETE_LIMIT_EXCEEDED');
      expect(await exists(s.local(`${HOME}/one/f0`))).toBe(true);
      expect(await exists(s.local(`${HOME}/two/f0`))).toBe(true);

      const single = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['one'], recursive: true });
      expect(single.status).toBe(200);
      expect(single.body.data.deleted).toEqual([`${HOME}/one`]);
    } finally {
      await updateFileTransferSettings(org.id, { zipMaxFiles: 50000 });
    }
  });
});

// ---------------------------------------------------------------------------
// Finding 4 — drag tickets
// ---------------------------------------------------------------------------

describe('drag tickets (finding 4)', () => {
  live('purpose "drag": one file, 60 s, one redemption', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.writeFile(s.local(`${HOME}/d.txt`), 'drag me');
    await fsp.mkdir(s.local(`${HOME}/dir`));
    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'd.txt', purpose: 'drag' });
    expect(t.status).toBe(200);
    expect(t.body.data).toMatchObject({ purpose: 'drag', singleUse: true });
    const ttl = await redis.ttl(`ft:dl:${t.body.data.ticket}`);
    expect(ttl).toBeGreaterThan(50);
    expect(ttl).toBeLessThanOrEqual(60);
    expect(new Date(t.body.data.expiresAt).getTime() - Date.now()).toBeLessThanOrEqual(60_000);

    const first = await request(app).get(t.body.data.url);
    expect(first.status).toBe(200);
    expect(first.text || first.body.toString()).toBe('drag me');
    const second = await request(app).get(t.body.data.url);
    expect(second.status).toBe(401);
    expect(second.body.error.code).toBe('TICKET_INVALID');

    // Files only, never zips or selections.
    expect((await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'dir', kind: 'zip', purpose: 'drag' })).status).toBe(400);
    expect((await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ paths: ['d.txt'], kind: 'zip', purpose: 'drag' })).status).toBe(400);
    expect((await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'd.txt', purpose: 'other' })).status).toBe(400);

    // An ordinary ticket is still reusable (resume).
    const plain = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ path: 'd.txt' });
    expect((await request(app).get(plain.body.data.url)).status).toBe(200);
    expect((await request(app).get(plain.body.data.url)).status).toBe(200);
  });

  live('drag tickets have their own rate-limit bucket', async () => {
    const third = await createTestUser(org.id, { role: 'member', name: 'Drag Hammer' });
    const thirdJwt = generateAccessToken({ userId: third.id, orgId: org.id });
    const s = await openSession('DOWNLOAD', { owner: third });
    await fsp.writeFile(s.local(`${HOME}/x.txt`), 'x');
    let last;
    for (let i = 0; i < 31; i += 1) {
      last = await auth(request(app).post(`${api(s)}/files/download-ticket`), thirdJwt).send({ path: 'x.txt', purpose: 'drag' });
    }
    expect(last.status).toBe(429);
    // Downloads are unaffected.
    const dl = await auth(request(app).post(`${api(s)}/files/download-ticket`), thirdJwt).send({ path: 'x.txt' });
    expect(dl.status).toBe(200);
  }, 30000);
});
