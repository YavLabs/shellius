/**
 * File API additions for the Files page (2.2.0, docs/plans/2.2.0-files-page.md
 * "Contract additions › File API additions"): batch / parents mkdir, move,
 * batch + recursive delete, multi-path zip tickets. Same harness as
 * terminalFiles.test.js: fake SFTP over a temp dir in the real hub, real
 * HTTP, Redis and audit rows.
 */

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import express from 'express';
import request from 'supertest';
import AdmZip from 'adm-zip';

import prisma from '../../config/db.js';
import terminalRouter from '../terminal.js';
import fileDownloadRouter from '../fileDownload.js';
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import * as hub from '../../services/terminalHub.js';
import * as sessionService from '../../services/sessionService.js';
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

function binary(res, cb) {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

let reachable = false;
let org;
let user;
let jwt;
const app = buildApp();
const opened = [];

/** A live hub session (kind files, like the Files page opens) on a fresh fake filesystem. */
async function openSession(mode) {
  const root = await makeRemoteRoot(HOME);
  const sftp = new FakeSftp(root, { home: HOME });
  const row = await sessionService.create({
    orgId: org.id,
    userId: user.id,
    sessionType: 'SFTP',
    authMethod: 'quick_connect',
    targetHost: '10.0.0.9',
    targetPort: 22,
    targetUser: 'tester',
    metadata: {},
  });
  hub.create({
    kind: 'files',
    id: row.id,
    orgId: org.id,
    userId: user.id,
    client: new FakeClient(sftp),
    stream: null,
    meta: { targetHost: '10.0.0.9', targetPort: 22, targetUser: 'tester', authMethod: 'quick_connect', serverId: null },
    fileTransfer: { mode, maxBytes: 10 * 1024 * MIB, chunkBytes: MIB },
  });
  const s = { id: row.id, root, sftp, local: (p) => path.join(root, p) };
  opened.push(s);
  return s;
}

const api = (s) => `/api/terminal/sessions/${s.id}`;
const auth = (r) => r.set('Authorization', `Bearer ${jwt}`);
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

const audits = (action, sessionId) =>
  prisma.auditLog.findMany({ where: { orgId: org.id, action, resourceId: sessionId }, orderBy: { createdAt: 'asc' } });

beforeAll(async () => {
  reachable = await dbReachable();
  if (!reachable) {
    console.warn('[skip] terminalFilesBatch: no live DB');
    return;
  }
  org = await createTestOrg();
  user = await createTestUser(org.id, { role: 'member', name: 'Batch Files User' });
  jwt = generateAccessToken({ userId: user.id, orgId: org.id });
});

afterAll(async () => {
  if (!reachable || !org) return;
  for (const s of opened) {
    await hub.end(s.id, 'closed').catch(() => {});
    await fsp.rm(s.root, { recursive: true, force: true }).catch(() => {});
  }
  await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await cleanupOrg(org.id);
});

const live = (name, fn) =>
  test(name, async () => {
    if (!reachable) return;
    await fn();
  });

// ---------------------------------------------------------------------------
// mkdir
// ---------------------------------------------------------------------------

describe('mkdir: parents and batch', () => {
  live('parents: creates every missing level, existing folders are fine, each created folder audited', async () => {
    const s = await openSession('FULL');
    const res = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'a/b/c', parents: true });
    expect(res.status).toBe(200);
    expect(res.body.data.entry).toMatchObject({ path: `${HOME}/a/b/c`, type: 'dir' });
    expect(fs.statSync(s.local(`${HOME}/a/b/c`)).isDirectory()).toBe(true);
    const again = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'a/b/c', parents: true });
    expect(again.status).toBe(200);
    const rows = await audits('session.file.mkdir', s.id);
    expect(rows.map((r) => r.metadata.path)).toEqual([`${HOME}/a`, `${HOME}/a/b`, `${HOME}/a/b/c`]);

    // Without parents the old rules hold.
    const exists = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'a' });
    expect(exists.status).toBe(409);
    expect(exists.body.error.code).toBe('ALREADY_EXISTS');
  });

  live('batch: { paths, parents } → { entries }; a file in the way is NOT_A_DIRECTORY (and .denied)', async () => {
    const s = await openSession('FULL');
    const res = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ paths: ['up/x/1', 'up/x/2', 'up/y', 'up/x/1'], parents: true });
    expect(res.status).toBe(200);
    expect(res.body.data.entries.map((e) => e.path)).toEqual([`${HOME}/up/x/1`, `${HOME}/up/x/2`, `${HOME}/up/y`]);

    await fsp.writeFile(s.local(`${HOME}/up/file`), 'f');
    const blocked = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ paths: ['up/file/sub'], parents: true });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error.code).toBe('NOT_A_DIRECTORY');
    const denied = await audits('session.file.mkdir.denied', s.id);
    expect(denied.at(-1).metadata).toMatchObject({ path: `${HOME}/up/file`, reason: 'NOT_A_DIRECTORY' });

    const tooMany = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ paths: Array.from({ length: 501 }, (_, i) => `m${i}`), parents: true });
    expect(tooMany.status).toBe(400);
    const both = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ path: 'p', paths: ['q'] });
    expect(both.status).toBe(400);
  });

  live('download-only sessions: refused and audited', async () => {
    const s = await openSession('DOWNLOAD');
    const res = await auth(request(app).post(`${api(s)}/files/mkdir`)).send({ paths: ['a', 'b'], parents: true });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UPLOAD_NOT_ALLOWED');
    expect((await audits('session.file.mkdir.denied', s.id)).length).toBe(1);
    expect(fs.existsSync(s.local(`${HOME}/a`))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// move
// ---------------------------------------------------------------------------

describe('move', () => {
  live('several items into a folder; each audited as session.file.rename; conflicts and missing items reported per item', async () => {
    const s = await openSession('FULL');
    const h = (p) => s.local(`${HOME}/${p}`);
    await fsp.mkdir(h('dest'));
    await fsp.mkdir(h('docs/inner'), { recursive: true });
    await fsp.writeFile(h('docs/inner/x.txt'), 'x');
    await fsp.writeFile(h('a.txt'), 'A');
    await fsp.writeFile(h('b.txt'), 'B');
    await fsp.writeFile(h('dest/b.txt'), 'old');

    const res = await auth(request(app).post(`${api(s)}/files/move`)).send({ paths: ['a.txt', 'docs', 'b.txt', 'missing'], to: 'dest' });
    expect(res.status).toBe(200);
    expect(res.body.data.moved.map((e) => e.path)).toEqual([`${HOME}/dest/a.txt`, `${HOME}/dest/docs`]);
    expect(res.body.data.failed).toEqual([
      expect.objectContaining({ path: `${HOME}/b.txt`, code: 'ALREADY_EXISTS' }),
      expect.objectContaining({ path: `${HOME}/missing`, code: 'PATH_NOT_FOUND' }),
    ]);
    expect(fs.readFileSync(h('dest/docs/inner/x.txt'), 'utf8')).toBe('x');
    const rows = await audits('session.file.rename', s.id);
    expect(rows.map((r) => [r.metadata.from, r.metadata.to, r.metadata.via])).toEqual([
      [`${HOME}/a.txt`, `${HOME}/dest/a.txt`, 'move'],
      [`${HOME}/docs`, `${HOME}/dest/docs`, 'move'],
    ]);
    expect((await audits('session.file.rename.denied', s.id)).map((r) => r.metadata.reason)).toEqual(['ALREADY_EXISTS']);

    const over = await auth(request(app).post(`${api(s)}/files/move`)).send({ paths: ['b.txt'], to: 'dest', overwrite: true });
    expect(over.body.data.moved).toHaveLength(1);
    expect(fs.readFileSync(h('dest/b.txt'), 'utf8')).toBe('B');
  });

  live('a folder into itself, its own subfolder, or through a link into itself: INVALID_MOVE', async () => {
    const s = await openSession('FULL');
    const h = (p) => s.local(`${HOME}/${p}`);
    await fsp.mkdir(h('top/child/deep'), { recursive: true });
    await fsp.mkdir(h('elsewhere'));
    await fsp.symlink(h('top/child'), h('elsewhere/sneaky'));
    for (const to of ['top', 'top/child', 'top/child/deep', 'elsewhere/sneaky']) {
      const res = await auth(request(app).post(`${api(s)}/files/move`)).send({ paths: ['top'], to });
      expect([to, res.status, res.body.data.failed[0]?.code]).toEqual([to, 200, 'INVALID_MOVE']);
    }
    // Already in that folder.
    const same = await auth(request(app).post(`${api(s)}/files/move`)).send({ paths: ['top/child'], to: 'top' });
    expect(same.body.data.failed[0].code).toBe('INVALID_MOVE');
    expect(fs.existsSync(h('top/child/deep'))).toBe(true);
  });

  live('destination must be a folder; download-only refused and audited', async () => {
    const s = await openSession('FULL');
    await fsp.writeFile(s.local(`${HOME}/f`), 'f');
    const notDir = await auth(request(app).post(`${api(s)}/files/move`)).send({ paths: ['f'], to: 'f' });
    expect(notDir.status).toBe(400);
    expect(notDir.body.error.code).toBe('NOT_A_DIRECTORY');
    const missing = await auth(request(app).post(`${api(s)}/files/move`)).send({ paths: ['f'], to: 'nope' });
    expect(missing.status).toBe(404);

    const ro = await openSession('DOWNLOAD');
    const res = await auth(request(app).post(`${api(ro)}/files/move`)).send({ paths: ['x'], to: '/tmp' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UPLOAD_NOT_ALLOWED');
    expect((await audits('session.file.rename.denied', ro.id)).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// delete
// ---------------------------------------------------------------------------

describe('delete: batch and recursive', () => {
  live('batch without recursive: files and empty folders go, a non-empty folder is NOT_EMPTY', async () => {
    const s = await openSession('FULL');
    const h = (p) => s.local(`${HOME}/${p}`);
    await fsp.writeFile(h('one'), '1');
    await fsp.mkdir(h('empty'));
    await fsp.mkdir(h('full'));
    await fsp.writeFile(h('full/x'), 'x');
    const res = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['one', 'empty', 'full', 'ghost'] });
    expect(res.status).toBe(200);
    expect(res.body.data.deleted).toEqual([`${HOME}/one`, `${HOME}/empty`]);
    expect(res.body.data.failed.map((f) => [f.path, f.code])).toEqual([
      [`${HOME}/full`, 'NOT_EMPTY'],
      [`${HOME}/ghost`, 'PATH_NOT_FOUND'],
    ]);
    expect(fs.existsSync(h('full/x'))).toBe(true);
    expect((await audits('session.file.delete.denied', s.id)).map((r) => r.metadata.reason)).toEqual(['NOT_EMPTY']);
  });

  live('recursive: removes the tree, never follows links (their targets survive), audits fileCount', async () => {
    const s = await openSession('FULL');
    const h = (p) => s.local(`${HOME}/${p}`);
    await fsp.mkdir(h('keep'));
    await fsp.writeFile(h('keep/precious'), 'do not touch');
    await fsp.mkdir(h('tree/a/b'), { recursive: true });
    await fsp.writeFile(h('tree/1'), '1');
    await fsp.writeFile(h('tree/a/2'), '2');
    await fsp.writeFile(h('tree/a/b/3'), '3');
    await fsp.writeFile(h('tree/a/.x.shellius-part-AAAAAAAAAAAAAAAAAAAAAA'), 'part');
    await fsp.symlink(h('keep'), h('tree/a/link-to-keep'));
    await fsp.symlink(h('keep/precious'), h('tree/link-to-file'));

    const res = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['tree'], recursive: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ deleted: [`${HOME}/tree`], failed: [] });
    expect(fs.existsSync(h('tree'))).toBe(false);
    expect(fs.readFileSync(h('keep/precious'), 'utf8')).toBe('do not touch');
    const row = (await audits('session.file.delete', s.id)).at(-1);
    expect(row.metadata).toMatchObject({ path: `${HOME}/tree`, type: 'dir', recursive: true, fileCount: 6, dirCount: 3 });

    // Query form with recursive=true; a top-level link is removed, not followed.
    await fsp.mkdir(h('q/r'), { recursive: true });
    await fsp.writeFile(h('q/r/z'), 'z');
    const q = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'q', recursive: true });
    expect(q.body.data).toMatchObject({ path: `${HOME}/q`, fileCount: 1, dirCount: 2 });
    await fsp.symlink(h('keep'), h('toplink'));
    const link = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['toplink'], recursive: true });
    expect(link.body.data.deleted).toEqual([`${HOME}/toplink`]);
    expect(fs.readFileSync(h('keep/precious'), 'utf8')).toBe('do not touch');
  });

  live('recursive: bounded by the zip limits — too big means nothing is deleted', async () => {
    const s = await openSession('FULL');
    const h = (p) => s.local(`${HOME}/${p}`);
    await fsp.mkdir(h('big'));
    for (let i = 0; i < 5; i += 1) await fsp.writeFile(h(`big/f${i}`), 'x');
    await updateFileTransferSettings(org.id, { zipMaxFiles: 3 });
    try {
      const res = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['big'], recursive: true });
      // One budget for the whole batch (security review #2): over it, the
      // request is refused as a whole before anything is deleted.
      expect(res.status).toBe(413);
      expect(res.body.error).toMatchObject({ code: 'DELETE_LIMIT_EXCEEDED', details: { batch: true } });
      expect(fs.readdirSync(h('big'))).toHaveLength(5);
      const single = await auth(request(app).delete(`${api(s)}/files`)).query({ path: 'big', recursive: true });
      expect(single.status).toBe(413);
      expect(single.body.error.code).toBe('DELETE_LIMIT_EXCEEDED');
    } finally {
      await updateFileTransferSettings(org.id, { zipMaxFiles: 50000 });
    }
  });

  live('download-only: refused and audited; bad bodies are 400', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.writeFile(s.local(`${HOME}/f`), 'f');
    const res = await auth(request(app).delete(`${api(s)}/files`)).send({ paths: ['f'], recursive: true });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('UPLOAD_NOT_ALLOWED');
    expect((await audits('session.file.delete.denied', s.id)).length).toBe(1);
    expect(fs.existsSync(s.local(`${HOME}/f`))).toBe(true);
    const full = await openSession('FULL');
    expect((await auth(request(app).delete(`${api(full)}/files`)).send({})).status).toBe(400);
    expect((await auth(request(app).delete(`${api(full)}/files`)).send({ paths: [] })).status).toBe(400);
    expect((await auth(request(app).delete(`${api(full)}/files`)).send({ paths: Array(1001).fill('x') })).status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// multi-path zip
// ---------------------------------------------------------------------------

describe('download-ticket: several items as one zip', () => {
  live('same-folder selection → <parent>-<n>-items.zip with files and folders; links skipped; audited', async () => {
    const s = await openSession('DOWNLOAD');
    const h = (p) => s.local(`${HOME}/${p}`);
    await fsp.mkdir(h('proj/src/lib'), { recursive: true });
    await fsp.writeFile(h('proj/README.md'), 'readme');
    await fsp.writeFile(h('proj/src/main.js'), 'main');
    await fsp.writeFile(h('proj/src/lib/util.js'), 'util');
    await fsp.writeFile(h('proj/not-selected'), 'no');
    await fsp.symlink('/etc/passwd', h('proj/pw'));

    const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({
      kind: 'zip',
      paths: ['proj/README.md', 'proj/src', `${HOME}/proj/pw`],
    });
    expect(t.status).toBe(200);
    expect(t.body.data).toMatchObject({ fileCount: 3, itemCount: 3, filename: 'proj-3-items.zip' });

    const res = await request(app).get(t.body.data.url).buffer(true).parse(binary);
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toContain('filename="proj-3-items.zip"');
    const zip = new AdmZip(res.body);
    const names = zip.getEntries().map((e) => e.entryName).sort();
    expect(names).toEqual(
      expect.arrayContaining(['proj-3-items/README.md', 'proj-3-items/src/main.js', 'proj-3-items/src/lib/util.js', 'proj-3-items/_shellius_skipped.txt'])
    );
    expect(names.some((n) => n.includes('not-selected'))).toBe(false);
    expect(zip.readAsText('proj-3-items/_shellius_skipped.txt')).toContain('pw\tsymbolic link (not followed)');
    const row = (await waitForAudits({ orgId: org.id, action: 'session.file.download_zip', resourceId: s.id })).at(-1);
    expect(row.metadata).toMatchObject({ path: `${HOME}/proj`, itemCount: 3, fileCount: 3 });

    // Ticket IP pinning applies as for any ticket.
    const elsewhere = await request(app).get(t.body.data.url).set('X-Forwarded-For', '203.0.113.9');
    expect(elsewhere.status).toBe(401);
    expect(elsewhere.body.error.code).toBe('TICKET_INVALID');
  });

  live('refusals: different folders, the folder itself, paths without kind zip, too many, missing item', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.mkdir(s.local(`${HOME}/a`));
    await fsp.mkdir(s.local(`${HOME}/b`));
    await fsp.writeFile(s.local(`${HOME}/a/1`), '1');
    await fsp.writeFile(s.local(`${HOME}/b/2`), '2');
    const ticket = (body) => auth(request(app).post(`${api(s)}/files/download-ticket`)).send(body);

    const diff = await ticket({ kind: 'zip', paths: ['a/1', 'b/2'] });
    expect([diff.status, diff.body.error.code]).toEqual([400, 'NOT_SAME_FOLDER']);
    const root = await ticket({ kind: 'zip', paths: ['/'] });
    expect([root.status, root.body.error.code]).toEqual([400, 'NOT_SAME_FOLDER']);
    const asFile = await ticket({ kind: 'file', paths: ['a/1'] });
    expect(asFile.status).toBe(400);
    const noKind = await ticket({ paths: ['a/1'] });
    expect(noKind.status).toBe(400);
    const many = await ticket({ kind: 'zip', paths: Array.from({ length: 1001 }, (_, i) => `a/${i}`) });
    expect(many.status).toBe(400);
    const missing = await ticket({ kind: 'zip', paths: ['a/1', 'a/ghost'] });
    expect([missing.status, missing.body.error.code]).toEqual([404, 'PATH_NOT_FOUND']);
  });

  live('limits: the whole selection counts against zipMaxFiles / maxBytes (413, .denied), mode NONE refused', async () => {
    const s = await openSession('DOWNLOAD');
    await fsp.mkdir(s.local(`${HOME}/sel/d`), { recursive: true });
    await fsp.writeFile(s.local(`${HOME}/sel/x`), 'x');
    await fsp.writeFile(s.local(`${HOME}/sel/d/y`), 'y');
    await fsp.writeFile(s.local(`${HOME}/sel/d/z`), 'z');
    await updateFileTransferSettings(org.id, { zipMaxFiles: 2 });
    try {
      const t = await auth(request(app).post(`${api(s)}/files/download-ticket`)).send({ kind: 'zip', paths: ['sel/x', 'sel/d'] });
      expect(t.status).toBe(413);
      expect(t.body.error.code).toBe('ZIP_LIMIT_EXCEEDED');
      expect((await audits('session.file.download_zip.denied', s.id)).at(-1).metadata).toMatchObject({ reason: 'ZIP_LIMIT_EXCEEDED', itemCount: 2 });
    } finally {
      await updateFileTransferSettings(org.id, { zipMaxFiles: 50000 });
    }
    const none = await openSession('NONE');
    const res = await auth(request(app).post(`${api(none)}/files/download-ticket`)).send({ kind: 'zip', paths: ['x'] });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FILE_TRANSFER_DISABLED');
  });
});
