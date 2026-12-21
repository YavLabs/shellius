/**
 * File transfer (2.2.0) — effective mode at approval time.
 *
 * Part 1 is pure: the narrowing table of docs/plans/2.2.0-file-transfer-
 * contract.md section 2, the hub-mode fallbacks and the org settings
 * normalizer. Part 2 drives the real submit() / review() / intent code
 * against the live test DB (dbReachable skip pattern, see testDbHelper.js).
 */

import prisma from '../../config/db.js';
import { submit, review, getAccessIntent, getAccessIntentsBulk } from '../accessRequestService.js';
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
    ['UPLOAD_ON_REQUEST', { uploadRequested: true, reviewed: true }, 'FULL'],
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
    });
    expect(fileTransferSettingsFromSettings({})).toEqual({ ...FILE_TRANSFER_DEFAULTS });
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

    // Email link / chat button: no allowUpload → upload as requested.
    const again = await ask(servers.reviewed, true);
    const asRequested = await review({ requestId: again.id, reviewerId: manager.id, decision: 'approve', via: 'email_token' });
    expect(asRequested.fileTransferMode).toBe('FULL');
    await prisma.accessRequest.update({ where: { id: again.id }, data: { status: 'REVOKED' } });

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
