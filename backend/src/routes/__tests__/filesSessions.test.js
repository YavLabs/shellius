/**
 * Files page sessions (2.2.0) — routes/files.js, services/filesSessionService.js,
 * the shared connection resolver (services/connectionTarget.js) and the hub's
 * `kind`, end to end over HTTP and the terminal WebSocket.
 *
 * The SSH side is a real ssh2 server on 127.0.0.1 (fakeSshServer.js) behind
 * a Keystore (credential-mode) server row, so the real connect, host-key
 * pinning, Session row, SFTP channel and hub code run. Lifecycle timing
 * (idle timeout) is driven with jest fake timers on a hub record over the
 * fake SFTP client. Skips without a live Postgres + Redis (dbReachable).
 */

import http from 'http';
import { jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import WebSocket from 'ws';

import prisma from '../../config/db.js';
import filesRouter from '../files.js';
import terminalRouter from '../terminal.js';
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import { generateApiToken } from '../../utils/apiToken.js';
import { encrypt } from '../../utils/crypto.js';
import * as hub from '../../services/terminalHub.js';
import * as sessionService from '../../services/sessionService.js';
import * as sftpService from '../../services/sftpService.js';
import * as wsTicketService from '../../services/wsTicketService.js';
import * as quickConnectService from '../../services/quickConnectService.js';
import * as target from '../../services/connectionTarget.js';
import { attachWebSocketServer } from '../../services/terminalService.js';
import { updateFileTransferSettings } from '../../services/orgService.js';
import { FakeSftp, FakeClient, makeRemoteRoot } from '../../services/__tests__/fakeSftp.js';
import { startFakeSshServer } from '../../services/__tests__/fakeSshServer.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from '../../services/__tests__/testDbHelper.js';

hub.stopExpiryWatcher();

const OLD_LOOPBACK = process.env.SSH_TARGET_ALLOW_LOOPBACK;

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/files', filesRouter);
  app.use('/api/terminal', terminalRouter);
  app.use(errorHandler);
  return app;
}

let reachable = false;
let org;
let customer;
let otherCustomer;
let user;
let other;
let jwt;
let otherJwt;
let ssh;
let srv;
let credential;
let httpServer;
let wsPort;
const app = buildApp();

const auth = (r, token = jwt) => r.set('Authorization', `Bearer ${token}`);

/** The hub writes its audit rows fire-and-forget: wait for one. */
async function auditFor(action, resourceId) {
  for (let i = 0; i < 500; i += 1) {
    const row = await prisma.auditLog.findFirst({ where: { orgId: org.id, action, resourceId } });
    if (row) return row;
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

async function approved({ accessType = 'SHELL', requester = user, server = srv, status = 'APPROVED', expiresAt, fileTransferMode = 'FULL' } = {}) {
  return prisma.accessRequest.create({
    data: {
      orgId: org.id,
      requesterId: requester.id,
      serverId: server.id,
      reason: 'files session test',
      requestedDuration: 3600,
      requestedPrincipal: 'tester',
      protocol: 'SSH',
      status,
      approvedAt: status === 'APPROVED' ? new Date() : null,
      expiresAt: expiresAt === undefined ? new Date(Date.now() + 3600_000) : expiresAt,
      fileTransferMode,
      accessType,
    },
  });
}

async function openFiles(body, token = jwt) {
  return auth(request(app).post('/api/files/sessions'), token).send(body);
}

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
    console.warn('[skip] filesSessions: no live DB');
    return;
  }
  process.env.SSH_TARGET_ALLOW_LOOPBACK = 'true';
  ssh = await startFakeSshServer();
  org = await createTestOrg();
  customer = await prisma.customer.create({ data: { orgId: org.id, name: 'Files Co', slug: `files-${Date.now()}` } });
  otherCustomer = await prisma.customer.create({ data: { orgId: org.id, name: 'Other Co', slug: `files-o-${Date.now()}` } });
  user = await createTestUser(org.id, { role: 'member', name: 'Files Session User' });
  other = await createTestUser(org.id, { role: 'member', name: 'Other Files User' });
  jwt = generateAccessToken({ userId: user.id, orgId: org.id });
  otherJwt = generateAccessToken({ userId: other.id, orgId: org.id });
  credential = await prisma.credential.create({
    data: { orgId: org.id, name: 'fake-ssh', username: ssh.username, authType: 'password', passwordEncrypted: encrypt(ssh.password) },
  });
  srv = await prisma.server.create({
    data: {
      orgId: org.id,
      customerId: customer.id,
      hostname: 'files-fake.internal',
      ipAddress: '127.0.0.1',
      port: ssh.port,
      environment: 'dev',
      protocol: 'ssh',
      sshUser: ssh.username,
      authMode: 'credential',
      credentialId: credential.id,
      provisionStatus: 'provisioned',
    },
  });
  await updateFileTransferSettings(org.id, { filesIdleMinutes: 30 });

  httpServer = http.createServer(app);
  attachWebSocketServer(httpServer);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  wsPort = httpServer.address().port;
});

afterAll(async () => {
  if (OLD_LOOPBACK === undefined) delete process.env.SSH_TARGET_ALLOW_LOOPBACK;
  else process.env.SSH_TARGET_ALLOW_LOOPBACK = OLD_LOOPBACK;
  if (!reachable || !org) return;
  await hub.endAll('shutdown');
  await new Promise((resolve) => httpServer.close(() => resolve()));
  await ssh.close();
  await prisma.quickConnectHistory?.deleteMany?.({ where: { orgId: org.id } }).catch(() => {});
  await prisma.apiToken.deleteMany({ where: { orgId: org.id } });
  await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await prisma.accessRequest.deleteMany({ where: { orgId: org.id } });
  await prisma.server.deleteMany({ where: { orgId: org.id } });
  await prisma.credential.deleteMany({ where: { orgId: org.id } });
  await prisma.customer.deleteMany({ where: { orgId: org.id } });
  await cleanupOrg(org.id);
});

// ---------------------------------------------------------------------------
// Open / list / keepalive / close
// ---------------------------------------------------------------------------

describe('Files sessions over HTTP', () => {
  live('open: SFTP channel only (no shell, pty or exec), SFTP session row, audit, hub shape', async () => {
    ssh.reset();
    const ar = await approved({ accessType: 'FILES_ONLY' });
    const res = await openFiles({ requestId: ar.id });
    expect(res.status).toBe(201);
    const s = res.body.data.session;
    expect(s).toMatchObject({
      kind: 'files',
      accessType: 'FILES_ONLY',
      state: 'open',
      authMethod: 'credential',
      accessRequestId: ar.id,
      canDuplicate: false,
      fileTransfer: { mode: 'FULL' },
      server: { id: srv.id },
    });
    expect(new Date(s.idleEndsAt).getTime()).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(new Date(s.endsAt).getTime()).toBeLessThanOrEqual(new Date(s.idleEndsAt).getTime());
    expect(ssh.events).toContain('sftp');
    expect(ssh.events).not.toContain('shell');
    expect(ssh.events).not.toContain('pty');
    expect(ssh.events.some((e) => e.startsWith('exec'))).toBe(false);

    const row = await prisma.session.findUnique({ where: { id: s.id } });
    expect(row).toMatchObject({ sessionType: 'SFTP', status: 'ACTIVE', accessRequestId: ar.id, serverId: srv.id });
    const audit = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'files_session.open', resourceId: s.id } });
    expect(audit.metadata).toMatchObject({ accessType: 'FILES_ONLY', accessRequestId: ar.id, serverId: srv.id });
    // The host key was pinned on the server row (TOFU), as for terminals.
    const pinned = await prisma.server.findUnique({ where: { id: srv.id } });
    expect(pinned.hostKeyFingerprint).toBeTruthy();

    // File API on the files session (stat goes over the real SFTP channel).
    const stat = await auth(request(app).get(`/api/terminal/sessions/${s.id}/files/stat`)).query({ path: '/home/tester' });
    expect(stat.status).toBe(200);
    expect(stat.body.data.entry.type).toBe('dir');

    await auth(request(app).delete(`/api/files/sessions/${s.id}`));
  });

  live('kind isolation: Files list vs terminal list; terminal operations do not see a files session', async () => {
    const ar = await approved();
    const opened = (await openFiles({ requestId: ar.id })).body.data.session;
    // A terminal-kind record for the same user, over the fake client.
    const root = await makeRemoteRoot();
    const term = await sessionService.create({ orgId: org.id, userId: user.id, sessionType: 'SSH', authMethod: 'quick_connect', targetHost: 'x', targetPort: 22, targetUser: 't', metadata: {} });
    const { FakeStream } = await import('../../services/__tests__/fakeSftp.js');
    hub.create({
      id: term.id,
      orgId: org.id,
      userId: user.id,
      client: new FakeClient(new FakeSftp(root)),
      stream: new FakeStream(),
      rows: 24,
      cols: 80,
      meta: { targetHost: 'x', targetPort: 22, targetUser: 't', authMethod: 'quick_connect' },
      fileTransfer: { mode: 'FULL' },
    });

    const files = await auth(request(app).get('/api/files/sessions'));
    expect(files.body.data.sessions.map((x) => x.id)).toEqual([opened.id]);
    const terms = await auth(request(app).get('/api/terminal/sessions'));
    expect(terms.body.data.sessions.map((x) => x.id)).toEqual([term.id]);
    expect(terms.body.data.sessions[0].kind).toBe('terminal');
    expect(terms.body.data.sessions[0].accessType).toBe('SHELL');

    // Terminal-only operations on a files session: not found.
    const rename = await auth(request(app).patch(`/api/terminal/sessions/${opened.id}`)).send({ label: 'x' });
    expect(rename.status).toBe(404);
    const close = await auth(request(app).post(`/api/terminal/sessions/${opened.id}/close`));
    expect(close.status).toBe(404);
    const dup = await auth(request(app).post(`/api/terminal/sessions/${opened.id}/duplicate`));
    expect(dup.status).toBe(404);
    expect(() => hub.attach(opened.id, { readyState: 1, send() {}, constructor: { OPEN: 1 } }, { userId: user.id, orgId: org.id })).toThrow(hub.HubError);
    // …and Files operations on a terminal session: not found either.
    const ka = await auth(request(app).post(`/api/files/sessions/${term.id}/keepalive`));
    expect(ka.status).toBe(404);
    const del = await auth(request(app).delete(`/api/files/sessions/${term.id}`));
    expect(del.status).toBe(404);
    expect(hub.has(term.id)).toBe(true);
    expect(hub.has(opened.id)).toBe(true);

    await hub.end(term.id, 'closed');
    await auth(request(app).delete(`/api/files/sessions/${opened.id}`));
  });

  live('keepalive and close: owner only; close ends the row and audits files_session.close', async () => {
    const ar = await approved();
    const s = (await openFiles({ requestId: ar.id })).body.data.session;

    const ka = await auth(request(app).post(`/api/files/sessions/${s.id}/keepalive`));
    expect(ka.status).toBe(200);
    expect(Object.keys(ka.body.data).sort()).toEqual(['endsAt', 'idleEndsAt']);
    const foreign = await auth(request(app).post(`/api/files/sessions/${s.id}/keepalive`), otherJwt);
    expect(foreign.status).toBe(403);
    const foreignClose = await auth(request(app).delete(`/api/files/sessions/${s.id}`), otherJwt);
    expect(foreignClose.status).toBe(403);
    expect((await auth(request(app).get('/api/files/sessions'), otherJwt)).body.data.sessions).toEqual([]);

    const closed = await auth(request(app).delete(`/api/files/sessions/${s.id}`));
    expect(closed.status).toBe(200);
    expect(closed.body.data.session).toMatchObject({ id: s.id, status: 'ENDED' });
    expect(closed.body.data.session.metadata.endReason).toBe('closed');
    const audit = await auditFor('files_session.close', s.id);
    expect(audit.metadata).toMatchObject({ reason: 'closed' });
    expect((await auth(request(app).delete(`/api/files/sessions/${s.id}`))).status).toBe(404);
    // The download / file API is gone with it.
    const after = await auth(request(app).get(`/api/terminal/sessions/${s.id}/files`));
    expect(after.status).toBe(404);
  });

  live('refusals: someone else\'s, pending, expired, out-of-scope, bad body', async () => {
    // A member can't even see someone else's request (getById → 403); an
    // admin who can see it is still not the requester (NOT_REQUESTER).
    const foreign = await approved({ requester: other });
    const r1 = await openFiles({ requestId: foreign.id });
    expect(r1.status).toBe(403);
    await expect(
      target.resolveTarget({
        purpose: 'files',
        userId: user.id,
        orgId: org.id,
        role: 'admin',
        permissions: new Set(['access_requests.view_all']),
        scope: { mode: 'all', customerIds: [] },
        requestId: foreign.id,
      })
    ).rejects.toMatchObject({ httpStatus: 403, code: 'NOT_REQUESTER', wsCode: 1008 });

    const pending = await approved({ status: 'PENDING', expiresAt: null });
    const r2 = await openFiles({ requestId: pending.id });
    expect(r2.status).toBe(409);
    expect(r2.body.error.code).toBe('ACCESS_REQUEST_NOT_APPROVED');

    const expired = await approved({ expiresAt: new Date(Date.now() - 1000) });
    const r3 = await openFiles({ requestId: expired.id });
    expect(r3.status).toBe(410);
    expect(r3.body.error.code).toBe('ACCESS_REQUEST_EXPIRED');

    expect((await openFiles({})).status).toBe(400);
    expect((await openFiles({ requestId: 'x', ticket: 'y' })).status).toBe(400);

    // Out of the caller's customer scope: indistinguishable from missing.
    const ar = await approved();
    await expect(
      target.resolveTarget({
        purpose: 'files',
        userId: user.id,
        orgId: org.id,
        role: 'member',
        permissions: new Set(),
        scope: { mode: 'customers', customerIds: [otherCustomer.id] },
        requestId: ar.id,
      })
    ).rejects.toMatchObject({ httpStatus: 404, code: 'SERVER_NOT_FOUND', wsCode: 1008 });
  });

  live('API tokens never reach /api/files, in any spelling', async () => {
    const { token, hash, prefix } = generateApiToken('personal');
    await prisma.apiToken.create({
      data: { orgId: org.id, userId: user.id, kind: 'personal', name: 'files test', tokenHash: hash, tokenPrefix: prefix, scopes: [], expiresAt: new Date(Date.now() + 3600_000) },
    });
    const ar = await approved();
    const probes = [
      request(app).post('/api/files/sessions').send({ requestId: ar.id }),
      request(app).get('/api/files/sessions'),
      request(app).get('/api/Files/sessions'),
      request(app).get('/api/FILES/Sessions'),
      request(app).post('/api/files//sessions/x/keepalive'),
      request(app).delete('/api/fIlEs/sessions/x'),
      request(app).get('/api/files/../files/sessions'),
    ];
    for (const probe of probes) {
      const res = await auth(probe, token);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('TOKEN_NOT_ALLOWED_HERE');
    }
    expect(hub.list(user.id, org.id, { kind: 'files' })).toEqual([]);
    await prisma.apiToken.deleteMany({ where: { orgId: org.id } });
  });

  live('Quick Connect ticket: opens a files session once; the ticket is single use', async () => {
    const { ticket } = await quickConnectService.createTicket(
      org.id,
      { id: user.id, role: 'admin', permissions: new Set(['quick_connect.use']) },
      { host: '127.0.0.1', port: ssh.port, username: ssh.username, auth: { type: 'password', password: ssh.password } }
    );
    const res = await openFiles({ ticket });
    expect(res.status).toBe(201);
    expect(res.body.data.session).toMatchObject({ kind: 'files', authMethod: 'quick_connect', accessType: 'SHELL', accessRequestId: null });
    // Quick Connect mode is the org setting (default download only).
    expect(res.body.data.session.fileTransfer.mode).toBe('DOWNLOAD');
    const again = await openFiles({ ticket });
    expect(again.status).toBe(410);
    await auth(request(app).delete(`/api/files/sessions/${res.body.data.session.id}`));
  });

  live('a target without SFTP fails the open and leaves no session behind', async () => {
    const noSftp = await startFakeSshServer({ sftp: false });
    const cred = await prisma.credential.create({
      data: { orgId: org.id, name: 'no-sftp', username: noSftp.username, authType: 'password', passwordEncrypted: encrypt(noSftp.password) },
    });
    const bare = await prisma.server.create({
      data: {
        orgId: org.id,
        customerId: customer.id,
        hostname: 'no-sftp.internal',
        ipAddress: '127.0.0.1',
        port: noSftp.port,
        environment: 'dev',
        protocol: 'ssh',
        sshUser: noSftp.username,
        authMode: 'credential',
        credentialId: cred.id,
      },
    });
    try {
      const ar = await approved({ server: bare });
      const res = await openFiles({ requestId: ar.id });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('SFTP_UNAVAILABLE');
      expect(hub.list(user.id, org.id, { kind: 'files' })).toEqual([]);
      const row = await prisma.session.findFirst({ where: { orgId: org.id, serverId: bare.id }, orderBy: { startedAt: 'desc' } });
      expect(row.status).not.toBe('ACTIVE');
    } finally {
      await noSftp.close();
    }
  });
});

// ---------------------------------------------------------------------------
// Terminal WebSocket through the shared resolver
// ---------------------------------------------------------------------------

function wsConnect(params) {
  return wsTicketService.issue({ userId: user.id, orgId: org.id, purpose: 'ssh', params }).then(
    ({ ticket }) =>
      new Promise((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/api/terminal/ssh?t=${encodeURIComponent(ticket)}&rows=24&cols=80`);
        const frames = [];
        ws.on('message', (data, isBinary) => {
          if (!isBinary) {
            try {
              frames.push(JSON.parse(data.toString('utf8')));
              return;
            } catch {
              /* terminal output */
            }
          }
          frames.push({ raw: data.toString('utf8') });
          if (frames.some((f) => f.type === 'connected')) resolve({ ws, frames, connected: true });
        });
        ws.on('close', (code, reason) => resolve({ ws, frames, code, reason: reason.toString('utf8') }));
        const check = setInterval(() => {
          if (frames.some((f) => f.type === 'connected')) {
            clearInterval(check);
            resolve({ ws, frames, connected: true });
          }
        }, 20);
        ws.on('close', () => clearInterval(check));
      })
  );
}

describe('web terminal WebSocket (shared resolver)', () => {
  live('a FILES_ONLY request is refused with 4403 "This access is files only — open it from Files"', async () => {
    ssh.reset();
    const ar = await approved({ accessType: 'FILES_ONLY' });
    const result = await wsConnect({ requestId: ar.id });
    expect(result.code).toBe(4403);
    expect(result.reason).toBe('This access is files only — open it from Files');
    // Refused before any connection to the target was made.
    expect(ssh.events).toEqual([]);
  });

  live('a SHELL request on the same server still opens a terminal (kind terminal, shell + pty)', async () => {
    ssh.reset();
    const ar = await approved();
    const result = await wsConnect({ requestId: ar.id });
    expect(result.connected).toBe(true);
    const connected = result.frames.find((f) => f.type === 'connected');
    expect(ssh.events).toEqual(expect.arrayContaining(['pty', 'shell']));
    const shape = hub.getPublic(connected.sessionId, { userId: user.id, orgId: org.id });
    expect(shape).toMatchObject({ kind: 'terminal', accessType: 'SHELL', idleEndsAt: null });
    const row = await prisma.session.findUnique({ where: { id: connected.sessionId } });
    expect(row.sessionType).toBe('SSH');
    await hub.end(connected.sessionId, 'closed');
    result.ws.terminate();
  });

  live('the same refusals as before for someone else\'s and expired requests (1008)', async () => {
    const foreign = await approved({ requester: other });
    const r1 = await wsConnect({ requestId: foreign.id });
    expect(r1.code).toBe(1008);
    expect(r1.reason).toBe('You do not have permission to view this access request');
    const expired = await approved({ expiresAt: new Date(Date.now() - 1000) });
    const r2 = await wsConnect({ requestId: expired.id });
    expect(r2.code).toBe(1008);
    expect(r2.reason).toBe('Access request has expired');
  });
});

// ---------------------------------------------------------------------------
// Lifecycle on the hub: idle (fake timers), busy, keepalive, expiry, revoke
// ---------------------------------------------------------------------------

describe('Files session lifecycle (hub)', () => {
  async function filesRec({ idleMinutes = 30, accessRequestId = null, accessRequestExpiresAt = null } = {}) {
    const root = await makeRemoteRoot();
    const row = await sessionService.create({
      orgId: org.id,
      userId: user.id,
      sessionType: 'SFTP',
      authMethod: 'credential',
      targetHost: '127.0.0.1',
      targetPort: 22,
      targetUser: 'tester',
      accessRequestId,
      metadata: { kind: 'files' },
    });
    hub.create({
      kind: 'files',
      id: row.id,
      orgId: org.id,
      userId: user.id,
      client: new FakeClient(new FakeSftp(root)),
      stream: null,
      meta: { targetHost: '127.0.0.1', targetPort: 22, targetUser: 'tester', authMethod: 'credential', accessRequestId },
      accessRequestExpiresAt,
      idleMinutes,
      fileTransfer: { mode: 'FULL' },
    });
    return row.id;
  }

  async function settle(id) {
    for (let i = 0; i < 2000; i += 1) {
      const row = await prisma.session.findUnique({ where: { id } });
      if (row.status !== 'ACTIVE') return row;
      await new Promise((r) => setImmediate(r));
    }
    return prisma.session.findUnique({ where: { id } });
  }

  const FAKE = { doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] };

  live('idle: ends after filesIdleMinutes; keepalive and file calls reset it; a running transfer holds it open', async () => {
    jest.useFakeTimers(FAKE);
    let id;
    try {
      id = await filesRec({ idleMinutes: 30 });
      jest.advanceTimersByTime(20 * 60_000);
      expect(hub.keepalive(id, { userId: user.id, orgId: org.id }).idleEndsAt).toBeTruthy();
      jest.advanceTimersByTime(20 * 60_000);
      expect(hub.has(id)).toBe(true); // 40 min since open, 20 since keep-alive

      // A file API call is activity too (sftpService touches the hub).
      await sftpService.list(id, { userId: user.id, orgId: org.id }, { path: '/' }).catch(() => {});
      jest.advanceTimersByTime(25 * 60_000);
      expect(hub.has(id)).toBe(true);

      // Busy (a transfer holds a slot): not ended, re-armed.
      const st = sftpService.__testing.states.get(id);
      st.active.set('test-transfer', 1);
      jest.advanceTimersByTime(31 * 60_000);
      expect(hub.has(id)).toBe(true);
      st.active.delete('test-transfer');

      jest.advanceTimersByTime(31 * 60_000);
      expect(hub.has(id)).toBe(false);
    } finally {
      jest.useRealTimers();
    }
    const row = await settle(id);
    expect(row.status).toBe('ENDED');
    expect(row.metadata.endReason).toBe('idle');
    const audit = await auditFor('files_session.close', id);
    expect(audit.metadata).toMatchObject({ reason: 'idle' });
  });

  live('the org setting sets the idle timeout of new sessions', async () => {
    const ar = await approved();
    await updateFileTransferSettings(org.id, { filesIdleMinutes: 5 });
    try {
      const s = (await openFiles({ requestId: ar.id })).body.data.session;
      const idleIn = new Date(s.idleEndsAt).getTime() - Date.now();
      expect(idleIn).toBeGreaterThan(4 * 60_000);
      expect(idleIn).toBeLessThanOrEqual(5 * 60_000);
      await auth(request(app).delete(`/api/files/sessions/${s.id}`));
    } finally {
      await updateFileTransferSettings(org.id, { filesIdleMinutes: 30 });
    }
  });

  live('access expiry and revocation end files sessions like terminals', async () => {
    const { checkExpiries } = hub.__testing;
    const expiredId = await filesRec({ accessRequestExpiresAt: new Date(Date.now() - 1000) });
    const ar = await approved();
    const revokedId = await filesRec({ accessRequestId: ar.id, accessRequestExpiresAt: ar.expiresAt });
    await prisma.accessRequest.update({ where: { id: ar.id }, data: { status: 'REVOKED' } });
    await checkExpiries();
    expect((await settle(expiredId)).metadata.endReason).toBe('expired');
    expect((await settle(revokedId)).metadata.endReason).toBe('expired');
  });

  live('user revocation and shutdown end files sessions', async () => {
    const a = await filesRec();
    await hub.endAllForUser(user.id, org.id, 'revoked');
    expect((await settle(a)).metadata.endReason).toBe('revoked');
    const b = await filesRec();
    await hub.endAll('shutdown');
    expect((await settle(b)).metadata.endReason).toBe('shutdown');
  });
});

// ---------------------------------------------------------------------------
// Security review #2, finding 2: reuse + caps; INFO: principal validated up front
// ---------------------------------------------------------------------------

describe('Files session reuse and caps (security review #2)', () => {
  /** A fake live files record of the caller (no SSH), to fill the caps. */
  async function fakeRec(meta = {}) {
    const root = await makeRemoteRoot();
    const row = await sessionService.create({
      orgId: org.id,
      userId: user.id,
      sessionType: 'SFTP',
      authMethod: 'certificate',
      targetHost: '127.0.0.1',
      targetPort: 22,
      targetUser: 'tester',
      metadata: { kind: 'files' },
    });
    hub.create({
      kind: 'files',
      id: row.id,
      orgId: org.id,
      userId: user.id,
      client: new FakeClient(new FakeSftp(root)),
      stream: null,
      meta: { targetHost: '127.0.0.1', targetPort: 22, targetUser: 'tester', authMethod: 'certificate', ...meta },
      fileTransfer: { mode: 'FULL' },
    });
    return row.id;
  }

  const sessionsForAr = (ar) => prisma.session.count({ where: { orgId: org.id, accessRequestId: ar.id } });

  live('the same request again returns the open session (200, reused) — no second connection or row', async () => {
    const ar = await approved();
    const first = await openFiles({ requestId: ar.id });
    expect(first.status).toBe(201);
    expect(first.body.data).toMatchObject({ reused: false });
    ssh.reset();
    const again = await openFiles({ requestId: ar.id });
    expect(again.status).toBe(200);
    expect(again.body.data.reused).toBe(true);
    expect(again.body.data.session.id).toBe(first.body.data.session.id);
    expect(ssh.events).toHaveLength(0);
    expect(await sessionsForAr(ar)).toBe(1);

    // Two at once: one connection, one session.
    const ar2 = await approved();
    const both = await Promise.all([openFiles({ requestId: ar2.id }), openFiles({ requestId: ar2.id })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0].body.data.session.id).toBe(both[1].body.data.session.id);
    expect(await sessionsForAr(ar2)).toBe(1);
    await hub.endAllForUser(user.id, org.id, 'closed');
  });

  live('reuse re-checks the grant: a revoked request does not hand the session back', async () => {
    const ar = await approved();
    const first = await openFiles({ requestId: ar.id });
    expect(first.status).toBe(201);
    await prisma.accessRequest.update({ where: { id: ar.id }, data: { status: 'REVOKED' } });
    const again = await openFiles({ requestId: ar.id });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ACCESS_REQUEST_NOT_APPROVED');
    await hub.endAllForUser(user.id, org.id, 'closed');
  });

  live('caps: 2 per access request, 10 per user → 429 TOO_MANY_SESSIONS before anything is issued', async () => {
    const ar = await approved();
    await fakeRec({ accessRequestId: ar.id, principal: 'alice' });
    await fakeRec({ accessRequestId: ar.id, principal: 'bob' });
    ssh.reset();
    // A different principal is not a reuse; the request already has two.
    const third = await openFiles({ requestId: ar.id, principal: 'carol' });
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('TOO_MANY_SESSIONS');
    expect(ssh.events).toHaveLength(0);

    for (let i = 0; i < 8; i += 1) await fakeRec();
    expect(hub.list(user.id, org.id, { kind: 'files' })).toHaveLength(10);
    const other = await approved();
    const res = await openFiles({ requestId: other.id });
    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({ code: 'TOO_MANY_SESSIONS' });
    expect(ssh.events).toHaveLength(0);
    expect(await sessionsForAr(other)).toBe(0);
    // Quick Connect counts too.
    const qc = await openFiles({ ticket: 'x'.repeat(43) });
    expect(qc.status).toBe(429);
    await hub.endAllForUser(user.id, org.id, 'closed');
    expect((await openFiles({ requestId: other.id })).status).toBe(201);
    await hub.endAllForUser(user.id, org.id, 'closed');
  });

  live('principal is validated up front (login-name pattern)', async () => {
    const ar = await approved();
    for (const bad of ['Root', 'a b', '-x', 'x'.repeat(33), '../etc']) {
      const res = await openFiles({ requestId: ar.id, principal: bad });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });
});
