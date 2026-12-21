/**
 * File transfer (2.2.0) — effective mode at approval time.
 *
 * Part 1 is pure: the narrowing table of docs/plans/2.2.0-file-transfer-
 * contract.md section 2, the hub-mode fallbacks and the org settings
 * normalizer. Part 2 drives the real submit() / review() / intent code
 * against the live test DB (dbReachable skip pattern, see testDbHelper.js).
 */

import express from 'express';
import request from 'supertest';
import prisma from '../../config/db.js';
import approvalsRouter from '../../routes/approvals.js';
import accessRequestsRouter from '../../routes/accessRequests.js';
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import * as inviteService from '../inviteService.js';
import { buildActions } from '../notify/chatDispatch.js';
import { render as renderApprovalEmail } from '../../email/templates/accessRequestApprovalNeeded.js';
import { submit, review, getAccessIntent, getAccessIntentsBulk, submittedChatFields, generateSshCredentials } from '../accessRequestService.js';
import { generateCaKeyPair } from '../caService.js';
import {
  fileTransferSettingsFromSettings,
  getFileTransferSettings,
  updateFileTransferSettings,
  FILE_TRANSFER_DEFAULTS,
} from '../orgService.js';
import { effectiveMode, modeForAccessRequest, modeFromSetting } from '../fileTransferRules.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from './testDbHelper.js';

const MIB = 1024 * 1024;

describe('effectiveMode — policy narrowed by the request', () => {
  test.each([
    ['DISABLED', { uploadRequested: true }, 'NONE'],
    ['DISABLED', { uploadRequested: false }, 'NONE'],
    ['DOWNLOAD_ONLY', { uploadRequested: true }, 'DOWNLOAD'],
    ['DOWNLOAD_ONLY', { uploadRequested: false }, 'DOWNLOAD'],
    ['UPLOAD_ON_REQUEST', { uploadRequested: false }, 'DOWNLOAD'],
    ['UPLOAD_ON_REQUEST', { uploadRequested: true, reviewed: false }, 'FULL'],
    // A reviewed approval grants upload only when the approver said so.
    ['UPLOAD_ON_REQUEST', { uploadRequested: true, reviewed: true }, 'DOWNLOAD'],
    ['UPLOAD_ON_REQUEST', { uploadRequested: true, reviewed: true, allowUpload: true }, 'FULL'],
    ['UPLOAD_ON_REQUEST', { uploadRequested: true, reviewed: true, allowUpload: false }, 'DOWNLOAD'],
    ['UPLOAD_ON_REQUEST', { uploadRequested: false, reviewed: true, allowUpload: true }, 'DOWNLOAD'],
    ['FULL', { uploadRequested: false }, 'FULL'],
    ['FULL', { uploadRequested: true, reviewed: true, allowUpload: false }, 'FULL'],
  ])('%s %o → %s', (policy, opts, expected) => {
    expect(effectiveMode(policy, opts)).toBe(expected);
  });

  test('an unknown policy value fails closed to DOWNLOAD, never FULL', () => {
    expect(effectiveMode('SOMETHING_NEW', { uploadRequested: true })).toBe('DOWNLOAD');
    expect(effectiveMode(undefined)).toBe('DOWNLOAD');
  });

  test('requests approved before 2.2.0 (null mode) keep download-only', () => {
    expect(modeForAccessRequest({ fileTransferMode: null })).toBe('DOWNLOAD');
    expect(modeForAccessRequest({ fileTransferMode: 'FULL' })).toBe('FULL');
    expect(modeForAccessRequest({ fileTransferMode: 'NONE' })).toBe('NONE');
  });

  test('Quick Connect mode comes from the org setting', () => {
    expect(modeFromSetting('DISABLED')).toBe('NONE');
    expect(modeFromSetting('DOWNLOAD_ONLY')).toBe('DOWNLOAD');
    expect(modeFromSetting('FULL')).toBe('FULL');
  });
});

describe('settings.fileTransfer normalization', () => {
  test('absent key → contract defaults', () => {
    expect(fileTransferSettingsFromSettings(null)).toEqual({
      enabled: true,
      maxBytes: 10737418240,
      chunkBytes: 16777216,
      defaultMode: 'DOWNLOAD_ONLY',
      quickConnectMode: 'DOWNLOAD_ONLY',
      zipMaxFiles: 50000,
      filesIdleMinutes: 30,
    });
    expect(fileTransferSettingsFromSettings({})).toEqual({ ...FILE_TRANSFER_DEFAULTS });
  });

  test('filesIdleMinutes defaults to 30 and is clamped to 5 – 480 (2.2.0 Files page)', () => {
    const idle = (v) => fileTransferSettingsFromSettings({ fileTransfer: { filesIdleMinutes: v } }).filesIdleMinutes;
    expect(idle(undefined)).toBe(30);
    expect(idle(1)).toBe(5);
    expect(idle(10000)).toBe(480);
    expect(idle(45)).toBe(45);
    expect(idle('nope')).toBe(30);
  });

  test('chunkBytes is clamped to 1 MiB – 90 MiB', () => {
    expect(fileTransferSettingsFromSettings({ fileTransfer: { chunkBytes: 10 } }).chunkBytes).toBe(MIB);
    expect(fileTransferSettingsFromSettings({ fileTransfer: { chunkBytes: 500 * MIB } }).chunkBytes).toBe(90 * MIB);
    expect(fileTransferSettingsFromSettings({ fileTransfer: { chunkBytes: 8 * MIB } }).chunkBytes).toBe(8 * MIB);
  });

  test('only DISABLED | DOWNLOAD_ONLY | FULL are accepted as modes; enabled only turns off on false', () => {
    const s = fileTransferSettingsFromSettings({
      fileTransfer: { defaultMode: 'UPLOAD_ON_REQUEST', quickConnectMode: 'FULL', enabled: 'no' },
    });
    expect(s.defaultMode).toBe('DOWNLOAD_ONLY');
    expect(s.quickConnectMode).toBe('FULL');
    expect(s.enabled).toBe(true);
    expect(fileTransferSettingsFromSettings({ fileTransfer: { enabled: false } }).enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Live DB
// ---------------------------------------------------------------------------

describe('file transfer mode through submit / review / intents (live DB)', () => {
  let reachable;
  let org;
  let customer;
  let manager;
  let member;
  const servers = {};

  async function policyFor(server, fileTransfer, { requireApproval = false } = {}) {
    return prisma.accessPolicy.create({
      data: {
        orgId: org.id,
        name: `ft-${server.hostname}`,
        effect: 'ALLOW',
        targetServerIds: [server.id],
        allowedPrincipals: [],
        maxSessionDuration: 3600,
        requireApproval,
        autoApprove: !requireApproval,
        priority: 10,
        fileTransfer,
        subjects: { create: [{ subjectType: 'USER', subjectId: member.id }] },
      },
    });
  }

  async function server(name) {
    return prisma.server.create({
      data: {
        orgId: org.id,
        customerId: customer.id,
        hostname: `${name}.ft.internal`,
        ipAddress: `10.9.${Object.keys(servers).length}.1`,
        environment: 'dev',
        protocol: 'ssh',
        sshUser: 'ubuntu',
        provisionStatus: 'provisioned',
      },
    });
  }

  const ask = (srv, fileUploadRequested) =>
    submit({
      orgId: org.id,
      requesterId: member.id,
      serverId: srv.id,
      reason: 'Copy the nightly export off the box',
      requestedDuration: 3600,
      callerRole: 'member',
      ...(fileUploadRequested === undefined ? {} : { fileUploadRequested }),
    });

  beforeAll(async () => {
    reachable = await dbReachable();
    if (!reachable) {
      console.warn('[skip] fileTransferApproval: no live DB');
      return;
    }
    org = await createTestOrg();
    customer = await prisma.customer.create({ data: { orgId: org.id, name: 'FT Co', slug: `ft-${Date.now()}` } });
    manager = await createTestUser(org.id, { role: 'manager', name: 'FT Manager' });
    member = await createTestUser(org.id, { role: 'member', name: 'FT Member', data: { managerId: manager.id } });

    for (const [key, mode, opts] of [
      ['disabled', 'DISABLED'],
      ['download', 'DOWNLOAD_ONLY'],
      ['onrequest', 'UPLOAD_ON_REQUEST'],
      ['full', 'FULL'],
      ['reviewed', 'UPLOAD_ON_REQUEST', { requireApproval: true }],
    ]) {
      servers[key] = await server(key);
      await policyFor(servers[key], mode, opts);
    }
    servers.nopolicy = await server('nopolicy');
  });

  afterAll(async () => {
    if (!reachable || !org) return;
    await prisma.notification.deleteMany({ where: { orgId: org.id } });
    await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
    await prisma.accessRequestApprover.deleteMany({ where: { request: { orgId: org.id } } });
    await prisma.accessRequest.deleteMany({ where: { orgId: org.id } });
    await prisma.policySubject.deleteMany({ where: { policy: { orgId: org.id } } });
    await prisma.accessPolicy.deleteMany({ where: { orgId: org.id } });
    await prisma.server.deleteMany({ where: { orgId: org.id } });
    await prisma.customer.deleteMany({ where: { orgId: org.id } });
    await cleanupOrg(org.id);
  });

  const live = (name, fn) =>
    test(name, async () => {
      if (!reachable) return;
      await fn();
    });

  live('auto-approval applies the policy, narrowed by "I need to upload files"', async () => {
    const cases = [
      ['disabled', true, 'NONE'],
      ['download', true, 'DOWNLOAD'],
      ['onrequest', false, 'DOWNLOAD'],
      ['onrequest', true, 'FULL'],
      ['full', false, 'FULL'],
    ];
    for (const [key, upload, expected] of cases) {
      const ar = await ask(servers[key], upload);
      expect(ar.status).toBe('APPROVED');
      expect(ar.fileUploadRequested).toBe(upload);
      expect([key, ar.fileTransferMode]).toEqual([key, expected]);
      // Revoke so the next submit on the same server isn't a duplicate.
      await prisma.accessRequest.update({ where: { id: ar.id }, data: { status: 'REVOKED' } });
    }
    const audit = await prisma.auditLog.findFirst({
      where: { orgId: org.id, action: 'access_request.auto_approved' },
      orderBy: { createdAt: 'desc' },
    });
    expect(audit.metadata).toMatchObject({ fileTransferMode: 'FULL' });
  });

  live('omitting fileUploadRequested means "no upload"', async () => {
    const ar = await ask(servers.onrequest);
    expect(ar.fileUploadRequested).toBe(false);
    expect(ar.fileTransferMode).toBe('DOWNLOAD');
    await prisma.accessRequest.update({ where: { id: ar.id }, data: { status: 'REVOKED' } });
  });

  live('a pending request has no mode; the reviewer can approve with or without upload', async () => {
    const pending = await ask(servers.reviewed, true);
    expect(pending.status).toBe('PENDING');
    expect(pending.fileTransferMode).toBeNull();

    const withoutUpload = await review({ requestId: pending.id, reviewerId: manager.id, decision: 'approve', allowUpload: false });
    expect(withoutUpload.fileTransferMode).toBe('DOWNLOAD');
    const audit = await prisma.auditLog.findFirst({
      where: { orgId: org.id, action: 'access_request.approved', resourceId: pending.id },
    });
    expect(audit.metadata).toMatchObject({ fileUploadRequested: true, fileTransferMode: 'DOWNLOAD' });
    await prisma.accessRequest.update({ where: { id: pending.id }, data: { status: 'REVOKED' } });

    // Email link / chat button with no explicit choice: download only.
    const again = await ask(servers.reviewed, true);
    const silent = await review({ requestId: again.id, reviewerId: manager.id, decision: 'approve', via: 'email_token' });
    expect(silent.fileTransferMode).toBe('DOWNLOAD');
    await prisma.accessRequest.update({ where: { id: again.id }, data: { status: 'REVOKED' } });

    // Only an explicit "with upload" grants it.
    const third = await ask(servers.reviewed, true);
    const withUpload = await review({ requestId: third.id, reviewerId: manager.id, decision: 'approve', allowUpload: true, via: 'slack' });
    expect(withUpload.fileTransferMode).toBe('FULL');
    await prisma.accessRequest.update({ where: { id: third.id }, data: { status: 'REVOKED' } });

    // allowUpload: true can't widen a request that never asked for upload.
    const notAsked = await ask(servers.reviewed, false);
    const approved = await review({ requestId: notAsked.id, reviewerId: manager.id, decision: 'approve', allowUpload: true });
    expect(approved.fileTransferMode).toBe('DOWNLOAD');
    await prisma.accessRequest.update({ where: { id: notAsked.id }, data: { status: 'REVOKED' } });
  });

  live('intents report the matched policy\'s fileTransfer, the org default, and DISABLED under the kill switch', async () => {
    const one = await getAccessIntent({ orgId: org.id, userId: member.id, permissions: new Set(), serverId: servers.onrequest.id });
    expect(one.fileTransfer).toBe('UPLOAD_ON_REQUEST');

    const bulk = await getAccessIntentsBulk({
      orgId: org.id,
      userId: member.id,
      serverIds: [servers.full.id, servers.disabled.id, servers.nopolicy.id],
    });
    expect(bulk[servers.full.id].fileTransfer).toBe('FULL');
    expect(bulk[servers.disabled.id].fileTransfer).toBe('DISABLED');
    // No matching policy → the org default.
    expect(bulk[servers.nopolicy.id].fileTransfer).toBe('DOWNLOAD_ONLY');

    await updateFileTransferSettings(org.id, { defaultMode: 'FULL' });
    const withDefault = await getAccessIntentsBulk({ orgId: org.id, userId: member.id, serverIds: [servers.nopolicy.id] });
    expect(withDefault[servers.nopolicy.id].fileTransfer).toBe('FULL');

    await updateFileTransferSettings(org.id, { enabled: false });
    const killed = await getAccessIntent({ orgId: org.id, userId: member.id, permissions: new Set(), serverId: servers.full.id });
    expect(killed.fileTransfer).toBe('DISABLED');
    await updateFileTransferSettings(org.id, { enabled: true, defaultMode: 'DOWNLOAD_ONLY' });
  });

  live('settings: partial update merges, clamps chunk size, and keeps other settings keys', async () => {
    await prisma.organization.update({ where: { id: org.id }, data: { settings: { access: { prodBypassEnabled: false } } } });
    const next = await updateFileTransferSettings(org.id, { chunkBytes: 200 * MIB, zipMaxFiles: 10 });
    expect(next.chunkBytes).toBe(90 * MIB);
    expect(next.zipMaxFiles).toBe(10);
    expect(next.maxBytes).toBe(FILE_TRANSFER_DEFAULTS.maxBytes);
    expect(await getFileTransferSettings(org.id)).toEqual(next);
    const row = await prisma.organization.findUnique({ where: { id: org.id } });
    expect(row.settings.access).toEqual({ prodBypassEnabled: false });
  });
});

// ---------------------------------------------------------------------------
// Approvals outside the web review UI default to NO upload (review #5)
// ---------------------------------------------------------------------------

describe('chat / email / token-link approvals: upload only when chosen explicitly', () => {
  test('chat buttons: a plain Approve, plus "Approve with upload" only when upload was requested', async () => {
    const asked = await buildActions({
      orgId: 'o',
      event: { key: 'access_request.submitted' },
      context: { accessRequestId: 'r1', environment: 'dev', fileUploadRequested: true },
    });
    expect(asked.map((a) => [a.label, a.value])).toEqual([
      ['Approve without upload', 'approve:r1'],
      ['Approve with upload', 'approve_upload:r1'],
      ['Deny', 'deny:r1'],
    ]);
    const plain = await buildActions({
      orgId: 'o',
      event: { key: 'access_request.submitted' },
      context: { accessRequestId: 'r2', environment: 'dev' },
    });
    expect(plain.map((a) => a.value)).toEqual(['approve:r2', 'deny:r2']);
  });

  test('the chat message says upload was requested', () => {
    const base = { requester: { name: 'A' }, server: { hostname: 'h', environment: 'dev' }, requestedPrincipal: 'u', reason: 'r' };
    const asked = submittedChatFields({ ...base, fileUploadRequested: true });
    expect(asked.find((f) => f.label === 'Upload requested')?.value).toMatch(/Approve with upload/);
    expect(submittedChatFields(base).some((f) => f.label === 'Upload requested')).toBe(false);
  });

  test('the approval email says upload was requested, and what Approve does', () => {
    const base = {
      approverName: 'B',
      requesterName: 'A',
      serverHostname: 'h',
      environment: 'dev',
      reason: 'r',
      approveUrl: 'https://x.test/a',
      rejectUrl: 'https://x.test/r',
    };
    const asked = renderApprovalEmail({ ...base, uploadRequested: true });
    expect(asked.html).toContain('Upload requested:');
    expect(asked.html).toContain('Approve with upload');
    expect(asked.text).toContain('Upload requested: Yes');
    const plain = renderApprovalEmail(base);
    expect(plain.html).not.toContain('Upload requested');
    expect(plain.text).not.toContain('Upload requested');
  });

  let reachable = false;
  let org;
  let customer;
  let manager;
  let member;
  let srv;
  const app = express();
  app.use(express.json());
  app.use('/api/approvals', approvalsRouter);
  app.use('/api/access-requests', accessRequestsRouter);
  app.use(errorHandler);

  beforeAll(async () => {
    reachable = await dbReachable();
    if (!reachable) return;
    org = await createTestOrg();
    customer = await prisma.customer.create({ data: { orgId: org.id, name: 'FT5 Co', slug: `ft5-${Date.now()}` } });
    manager = await createTestUser(org.id, { role: 'manager', name: 'FT5 Manager' });
    member = await createTestUser(org.id, { role: 'member', name: 'FT5 Member', data: { managerId: manager.id } });
    srv = await prisma.server.create({
      data: {
        orgId: org.id,
        customerId: customer.id,
        hostname: 'ft5.internal',
        ipAddress: '10.55.0.1',
        environment: 'dev',
        protocol: 'ssh',
        sshUser: 'ubuntu',
        provisionStatus: 'provisioned',
      },
    });
    await prisma.accessPolicy.create({
      data: {
        orgId: org.id,
        name: 'ft5',
        effect: 'ALLOW',
        targetServerIds: [srv.id],
        allowedPrincipals: [],
        maxSessionDuration: 3600,
        requireApproval: true,
        autoApprove: false,
        priority: 10,
        fileTransfer: 'UPLOAD_ON_REQUEST',
        subjects: { create: [{ subjectType: 'USER', subjectId: member.id }] },
      },
    });
  });

  afterAll(async () => {
    if (!reachable || !org) return;
    await prisma.notification.deleteMany({ where: { orgId: org.id } });
    await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
    await prisma.accessRequestApprover.deleteMany({ where: { request: { orgId: org.id } } });
    await prisma.accessRequest.deleteMany({ where: { orgId: org.id } });
    await prisma.policySubject.deleteMany({ where: { policy: { orgId: org.id } } });
    await prisma.accessPolicy.deleteMany({ where: { orgId: org.id } });
    await prisma.server.deleteMany({ where: { orgId: org.id } });
    await prisma.customer.deleteMany({ where: { orgId: org.id } });
    await cleanupOrg(org.id);
  });

  const pending = async () => {
    const ar = await submit({
      orgId: org.id,
      requesterId: member.id,
      serverId: srv.id,
      reason: 'Push the hotfix build',
      requestedDuration: 3600,
      callerRole: 'member',
      fileUploadRequested: true,
    });
    expect(ar.status).toBe('PENDING');
    return ar;
  };
  const retire = (ar) => prisma.accessRequest.update({ where: { id: ar.id }, data: { status: 'REVOKED' } });
  const tokenFor = async (ar) =>
    (await inviteService.createResourceToken(manager.id, inviteService.TOKEN_TYPES.ACCESS_APPROVAL, ar.id, 24)).rawToken;

  test('token page: plain approve = download only; approve with upload = FULL; summary says upload was requested', async () => {
    if (!reachable) return;
    const a = await pending();
    const t1 = await tokenFor(a);
    const peek = await request(app).get(`/api/approvals/${t1}`);
    expect(peek.body.data.request.fileUploadRequested).toBe(true);
    const r1 = await request(app).post(`/api/approvals/${t1}`).send({ decision: 'approve' });
    expect(r1.status).toBe(200);
    expect((await prisma.accessRequest.findUnique({ where: { id: a.id } })).fileTransferMode).toBe('DOWNLOAD');
    await retire(a);

    const b = await pending();
    const t2 = await tokenFor(b);
    const r2 = await request(app).post(`/api/approvals/${t2}`).send({ decision: 'approve', allowUpload: true });
    expect(r2.status).toBe(200);
    expect((await prisma.accessRequest.findUnique({ where: { id: b.id } })).fileTransferMode).toBe('FULL');
    await retire(b);
  });

  test('web review route keeps its contract: omitted = as requested, false = without upload', async () => {
    if (!reachable) return;
    const jwt = generateAccessToken({ userId: manager.id, orgId: org.id });
    const a = await pending();
    const r1 = await request(app).patch(`/api/access-requests/${a.id}/review`).set('Authorization', `Bearer ${jwt}`).send({ decision: 'approve' });
    expect(r1.status).toBe(200);
    expect(r1.body.data.accessRequest.fileTransferMode).toBe('FULL');
    await retire(a);
    const b = await pending();
    const r2 = await request(app)
      .patch(`/api/access-requests/${b.id}/review`)
      .set('Authorization', `Bearer ${jwt}`)
      .send({ decision: 'approve', allowUpload: false });
    expect(r2.body.data.accessRequest.fileTransferMode).toBe('DOWNLOAD');
    await retire(b);
  });
});

// ---------------------------------------------------------------------------
// The CLI verifies the server's host key against the backend's pin (#7)
// ---------------------------------------------------------------------------

describe('ssh-credentials carry the pinned host key', () => {
  let reachable = false;
  let org;
  let member;
  let srv;

  beforeAll(async () => {
    reachable = await dbReachable();
    if (!reachable) return;
    org = await createTestOrg();
    await generateCaKeyPair(org.id, 'test-ca');
    const customer = await prisma.customer.create({ data: { orgId: org.id, name: 'HK Co', slug: `hk-${Date.now()}` } });
    member = await createTestUser(org.id, { role: 'member', name: 'HK Member' });
    srv = await prisma.server.create({
      data: {
        orgId: org.id,
        customerId: customer.id,
        hostname: 'hk.internal',
        ipAddress: '10.66.0.1',
        environment: 'dev',
        protocol: 'ssh',
        sshUser: 'ubuntu',
        provisionStatus: 'provisioned',
      },
    });
  });

  afterAll(async () => {
    if (!reachable || !org) return;
    await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
    await prisma.accessRequest.updateMany({ where: { orgId: org.id }, data: { certificateId: null } });
    await prisma.certificate.deleteMany({ where: { orgId: org.id } });
    await prisma.accessRequest.deleteMany({ where: { orgId: org.id } });
    await prisma.caKeyPair.deleteMany({ where: { orgId: org.id } });
    await prisma.server.deleteMany({ where: { orgId: org.id } });
    await prisma.customer.deleteMany({ where: { orgId: org.id } });
    await cleanupOrg(org.id);
  });

  test('null before the server is pinned, the pin afterwards', async () => {
    if (!reachable) return;
    const ar = await prisma.accessRequest.create({
      data: {
        orgId: org.id,
        requesterId: member.id,
        serverId: srv.id,
        reason: 'r',
        requestedPrincipal: 'ubuntu',
        requestedDuration: 3600,
        protocol: 'SSH',
        status: 'APPROVED',
        approvedAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
      },
    });
    const before = await generateSshCredentials({ requestId: ar.id, callerId: member.id });
    expect(before).toMatchObject({ hostKeyFingerprint: null, hostKeyAlgorithm: null });

    await prisma.server.update({
      where: { id: srv.id },
      data: { hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG', hostKeyAlgorithm: 'ssh-ed25519', hostKeyPinnedAt: new Date() },
    });
    const after = await generateSshCredentials({ requestId: ar.id, callerId: member.id });
    expect(after).toMatchObject({
      hostKeyFingerprint: 'SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
      hostKeyAlgorithm: 'ssh-ed25519',
    });
  });
});
