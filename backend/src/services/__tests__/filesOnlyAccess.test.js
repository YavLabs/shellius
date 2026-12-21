/**
 * "Files only" access (2.2.0, docs/plans/2.2.0-files-page.md "Contract
 * additions › Files-only access").
 *
 *   - resolveAccessType / caService critical-option allow-list (pure)
 *   - submit(): accessType asked for, forced by a filesOnly policy, refused
 *     over RDP; review() narrows to FILES_ONLY when the policy now says so
 *   - intents: accessType of the active request + filesOnlyForced
 *   - generateSshCredentials(): a FILES_ONLY certificate carries exactly
 *     force-command=internal-sftp and no extensions (checked with
 *     `ssh-keygen -L` on the real signed certificate); SHELL keeps the
 *     usual permits
 *   - certificateService.issue: the one critical option is allowed, others not
 *   - approval surfaces (chat fields, email, token page) say "Files only"
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';

import prisma from '../../config/db.js';
import accessRequestsRouter from '../../routes/accessRequests.js';
import approvalsRouter from '../../routes/approvals.js';
import policiesRouter from '../../routes/policies.js';
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import * as inviteService from '../inviteService.js';
import { render as renderApprovalEmail } from '../../email/templates/accessRequestApprovalNeeded.js';
import { submit, review, getAccessIntent, getAccessIntentsBulk, submittedChatFields, generateSshCredentials } from '../accessRequestService.js';
import { generateCaKeyPair, signCertificate, assertCriticalOptions } from '../caService.js';
import { issue as issueCertificate } from '../certificateService.js';
import { resolveAccessType, FILES_ONLY_CRITICAL_OPTIONS, FILES_ONLY_MESSAGE } from '../fileTransferRules.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from './testDbHelper.js';

const execFileAsync = promisify(execFile);

// Same shim as app.js: certificate serials are BigInt.
// eslint-disable-next-line no-extend-native
BigInt.prototype.toJSON = function toJSON() {
  return this.toString();
};

/** `ssh-keygen -L` of a certificate → { criticalOptions: [...], extensions: [...] } */
async function inspectCert(certText) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellius-cert-inspect-'));
  try {
    const file = path.join(dir, 'c-cert.pub');
    await fs.writeFile(file, `${certText.trim()}\n`);
    const { stdout } = await execFileAsync('ssh-keygen', ['-L', '-f', file]);
    const lines = stdout.split('\n').map((l) => l.trim());
    const section = (title) => {
      const i = lines.findIndex((l) => l.startsWith(title));
      if (i < 0) return [];
      if (/\(none\)/.test(lines[i])) return [];
      const out = [];
      for (let j = i + 1; j < lines.length && lines[j] && !/^[A-Z][a-z ]+:/.test(lines[j]); j += 1) out.push(lines[j]);
      return out;
    };
    return { criticalOptions: section('Critical Options:'), extensions: section('Extensions:'), raw: stdout };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('resolveAccessType', () => {
  test('requested type, narrowed (never widened) by a filesOnly policy', () => {
    expect(resolveAccessType('SHELL')).toBe('SHELL');
    expect(resolveAccessType(undefined)).toBe('SHELL');
    expect(resolveAccessType('something')).toBe('SHELL');
    expect(resolveAccessType('FILES_ONLY')).toBe('FILES_ONLY');
    expect(resolveAccessType('SHELL', { policyFilesOnly: true })).toBe('FILES_ONLY');
    expect(resolveAccessType('FILES_ONLY', { policyFilesOnly: false })).toBe('FILES_ONLY');
  });

  test('the refusal message is the contract one', () => {
    expect(FILES_ONLY_MESSAGE).toBe('This access is files only — open it from Files');
  });
});

describe('caService critical-option allow-list', () => {
  test('exactly force-command=internal-sftp is accepted', () => {
    expect(() => assertCriticalOptions({})).not.toThrow();
    expect(() => assertCriticalOptions({ 'force-command': 'internal-sftp' })).not.toThrow();
    for (const bad of [
      { 'force-command': '/bin/sh' },
      { 'force-command': 'internal-sftp -d /' },
      { 'source-address': '10.0.0.0/8' },
      { 'verify-required': '' },
      { 'force-command': 'internal-sftp', 'source-address': '0.0.0.0/0' },
    ]) {
      expect(() => assertCriticalOptions(bad)).toThrow(expect.objectContaining({ statusCode: 400, code: 'UNSUPPORTED_CRITICAL_OPTION' }));
    }
  });

  test('signCertificate refuses other critical options and extensions next to force-command before any I/O', async () => {
    const base = { orgId: 'o', publicKey: 'ssh-ed25519 AAAA', principals: ['u'], validitySeconds: 60, keyId: 'k' };
    await expect(signCertificate({ ...base, criticalOptions: { 'source-address': '1.2.3.4' } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      signCertificate({ ...base, criticalOptions: { 'force-command': 'internal-sftp' }, extensions: { 'permit-pty': '' } })
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});

describe('chat / email surfaces', () => {
  test('chat fields and the approval email say "Files only"', () => {
    const fields = submittedChatFields({
      requester: { name: 'A' },
      server: { hostname: 'h', environment: 'dev' },
      requestedPrincipal: 'u',
      reason: 'r',
      accessType: 'FILES_ONLY',
    });
    expect(fields).toContainEqual({ label: 'Access', value: 'Files only (SFTP, no shell)' });
    expect(submittedChatFields({ requester: { name: 'A' }, server: { hostname: 'h' }, accessType: 'SHELL' }).map((f) => f.label)).not.toContain('Access');

    const mail = renderApprovalEmail({ approverName: 'M', requesterName: 'A', serverHostname: 'h', environment: 'dev', reason: 'r', accessType: 'FILES_ONLY', approveUrl: 'x', rejectUrl: 'y' });
    expect(mail.text).toContain('Files only');
    expect(mail.html).toContain('Files only');
    const shell = renderApprovalEmail({ approverName: 'M', requesterName: 'A', serverHostname: 'h', environment: 'dev', reason: 'r', approveUrl: 'x', rejectUrl: 'y' });
    expect(shell.text).not.toContain('Files only');
  });
});

// ---------------------------------------------------------------------------
// Live DB
// ---------------------------------------------------------------------------

describe('files-only access through submit / review / intents / credentials (live DB)', () => {
  let reachable;
  let org;
  let customer;
  let manager;
  let member;
  const servers = {};

  const live = (name, fn) =>
    test(name, async () => {
      if (!reachable) return;
      await fn();
    });

  async function server(name, extra = {}) {
    return prisma.server.create({
      data: {
        orgId: org.id,
        customerId: customer.id,
        hostname: `${name}.fo.internal`,
        ipAddress: `10.77.${Object.keys(servers).length}.1`,
        environment: 'dev',
        protocol: 'ssh',
        sshUser: 'ubuntu',
        provisionStatus: 'provisioned',
        ...extra,
      },
    });
  }

  async function policyFor(srv, { filesOnly = false, requireApproval = false } = {}) {
    return prisma.accessPolicy.create({
      data: {
        orgId: org.id,
        name: `fo-${srv.hostname}`,
        effect: 'ALLOW',
        targetServerIds: [srv.id],
        allowedPrincipals: [],
        maxSessionDuration: 3600,
        requireApproval,
        autoApprove: !requireApproval,
        priority: 10,
        filesOnly,
        subjects: { create: [{ subjectType: 'USER', subjectId: member.id }] },
      },
    });
  }

  const ask = (srv, extra = {}) =>
    submit({
      orgId: org.id,
      requesterId: member.id,
      serverId: srv.id,
      reason: 'Pull the nightly export',
      requestedDuration: 3600,
      callerRole: 'member',
      ...extra,
    });
  const revoke = (ar) => prisma.accessRequest.update({ where: { id: ar.id }, data: { status: 'REVOKED' } });

  beforeAll(async () => {
    reachable = await dbReachable();
    if (!reachable) {
      console.warn('[skip] filesOnlyAccess: no live DB');
      return;
    }
    org = await createTestOrg();
    await generateCaKeyPair(org.id, 'fo-ca');
    customer = await prisma.customer.create({ data: { orgId: org.id, name: 'FO Co', slug: `fo-${Date.now()}` } });
    manager = await createTestUser(org.id, { role: 'manager', name: 'FO Manager' });
    member = await createTestUser(org.id, { role: 'member', name: 'FO Member', data: { managerId: manager.id } });
    servers.shell = await server('shell');
    await policyFor(servers.shell);
    servers.forced = await server('forced');
    servers.forcedPolicy = await policyFor(servers.forced, { filesOnly: true });
    servers.reviewed = await server('reviewed');
    servers.reviewedPolicy = await policyFor(servers.reviewed, { requireApproval: true });
    servers.rdp = await server('rdp', { protocol: 'rdp', rdpUsername: 'Administrator' });
    servers.rdpPolicy = await policyFor(servers.rdp, { filesOnly: true });
  });

  afterAll(async () => {
    if (!reachable || !org) return;
    await prisma.notification.deleteMany({ where: { orgId: org.id } });
    await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
    await prisma.userToken.deleteMany({ where: { user: { orgId: org.id } } });
    await prisma.accessRequestApprover.deleteMany({ where: { request: { orgId: org.id } } });
    await prisma.accessRequest.updateMany({ where: { orgId: org.id }, data: { certificateId: null } });
    await prisma.certificate.deleteMany({ where: { orgId: org.id } });
    await prisma.accessRequest.deleteMany({ where: { orgId: org.id } });
    await prisma.policySubject.deleteMany({ where: { policy: { orgId: org.id } } });
    await prisma.accessPolicy.deleteMany({ where: { orgId: org.id } });
    await prisma.caKeyPair.deleteMany({ where: { orgId: org.id } });
    await prisma.server.deleteMany({ where: { orgId: org.id } });
    await prisma.customer.deleteMany({ where: { orgId: org.id } });
    await cleanupOrg(org.id);
  });

  live('submit: SHELL by default, FILES_ONLY when asked, audited', async () => {
    const plain = await ask(servers.shell);
    expect(plain.accessType).toBe('SHELL');
    await revoke(plain);

    const files = await ask(servers.shell, { accessType: 'FILES_ONLY' });
    expect(files.status).toBe('APPROVED');
    expect(files.accessType).toBe('FILES_ONLY');
    const audit = await prisma.auditLog.findFirst({
      where: { orgId: org.id, action: 'access_request.auto_approved', resourceId: files.id },
    });
    expect(audit.metadata).toMatchObject({ accessType: 'FILES_ONLY' });
    await revoke(files);
  });

  live('a filesOnly policy forces FILES_ONLY even when SHELL is asked for', async () => {
    const ar = await ask(servers.forced, { accessType: 'SHELL' });
    expect(ar.accessType).toBe('FILES_ONLY');
    await revoke(ar);
  });

  live('RDP: files-only is refused, and a filesOnly policy never grants a desktop', async () => {
    await expect(ask(servers.shell, { protocol: 'RDP', accessType: 'FILES_ONLY' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_ACCESS_TYPE',
    });
    await expect(ask(servers.rdp, { protocol: 'RDP' })).rejects.toMatchObject({ statusCode: 403, code: 'FILES_ONLY_POLICY' });
  });

  live('pending requests keep their type; review narrows to FILES_ONLY if the policy became filesOnly', async () => {
    const pending = await ask(servers.reviewed, { accessType: 'FILES_ONLY' });
    expect(pending.status).toBe('PENDING');
    expect(pending.accessType).toBe('FILES_ONLY');
    const approved = await review({ requestId: pending.id, reviewerId: manager.id, decision: 'approve' });
    expect(approved.accessType).toBe('FILES_ONLY');
    const audit = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'access_request.approved', resourceId: pending.id } });
    expect(audit.metadata).toMatchObject({ accessType: 'FILES_ONLY' });
    await revoke(pending);

    const shellPending = await ask(servers.reviewed);
    expect(shellPending.accessType).toBe('SHELL');
    await prisma.accessPolicy.update({ where: { id: servers.reviewedPolicy.id }, data: { filesOnly: true } });
    try {
      const narrowed = await review({ requestId: shellPending.id, reviewerId: manager.id, decision: 'approve' });
      expect(narrowed.accessType).toBe('FILES_ONLY');
    } finally {
      await prisma.accessPolicy.update({ where: { id: servers.reviewedPolicy.id }, data: { filesOnly: false } });
      await revoke(shellPending);
    }
  });

  live('intents: filesOnlyForced from the policy, accessType of the active request', async () => {
    const none = await getAccessIntent({ orgId: org.id, userId: member.id, permissions: new Set(), serverId: servers.forced.id });
    expect(none).toMatchObject({ filesOnlyForced: true, accessType: null, hasActiveAccess: false });
    const shellIntent = await getAccessIntent({ orgId: org.id, userId: member.id, permissions: new Set(), serverId: servers.shell.id });
    expect(shellIntent.filesOnlyForced).toBe(false);

    const ar = await ask(servers.shell, { accessType: 'FILES_ONLY' });
    const one = await getAccessIntent({ orgId: org.id, userId: member.id, permissions: new Set(), serverId: servers.shell.id });
    expect(one).toMatchObject({ hasActiveAccess: true, accessType: 'FILES_ONLY', filesOnlyForced: false });
    const bulk = await getAccessIntentsBulk({ orgId: org.id, userId: member.id, serverIds: [servers.shell.id, servers.forced.id] });
    expect(bulk[servers.shell.id]).toMatchObject({ accessType: 'FILES_ONLY', filesOnlyForced: false });
    expect(bulk[servers.forced.id]).toMatchObject({ accessType: null, filesOnlyForced: true });
    await revoke(ar);
  });

  live('credentials: FILES_ONLY cert = force-command=internal-sftp and no extensions; SHELL keeps the permits', async () => {
    const files = await ask(servers.shell, { accessType: 'FILES_ONLY' });
    const creds = await generateSshCredentials({ requestId: files.id, callerId: member.id });
    expect(creds.accessType).toBe('FILES_ONLY');
    expect(creds.connectCommand).toMatch(/^sftp /);
    const cert = await inspectCert(creds.certificate);
    expect(cert.criticalOptions).toEqual(['force-command internal-sftp']);
    expect(cert.extensions).toEqual([]);
    const row = await prisma.certificate.findFirst({ where: { orgId: org.id, keyId: `ar-${files.id}` }, orderBy: { createdAt: 'desc' } });
    expect(row.criticalOptions).toEqual(FILES_ONLY_CRITICAL_OPTIONS);
    const audit = await prisma.auditLog.findFirst({
      where: { orgId: org.id, action: 'access_request.ssh_credentials_generated', resourceId: files.id },
    });
    expect(audit.metadata).toMatchObject({ accessType: 'FILES_ONLY' });
    await revoke(files);

    const shell = await ask(servers.shell);
    const shellCreds = await generateSshCredentials({ requestId: shell.id, callerId: member.id });
    expect(shellCreds.accessType).toBe('SHELL');
    expect(shellCreds.connectCommand).toMatch(/^ssh /);
    const shellCert = await inspectCert(shellCreds.certificate);
    expect(shellCert.criticalOptions).toEqual([]);
    expect(shellCert.extensions).toEqual(expect.arrayContaining(['permit-pty']));
    await revoke(shell);
  });

  live('certificateService.issue: force-command=internal-sftp is allowed (no extensions), anything else refused', async () => {
    const { stdout: pub } = await (async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellius-fo-key-'));
      try {
        await execFileAsync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', path.join(dir, 'k')]);
        return { stdout: await fs.readFile(path.join(dir, 'k.pub'), 'utf8') };
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    })();
    const base = { orgId: org.id, userId: member.id, serverId: servers.shell.id, principals: ['ubuntu'], validitySeconds: 600, publicKey: pub.trim() };
    const { signedCert } = await issueCertificate({ ...base, criticalOptions: { 'force-command': 'internal-sftp' } });
    const cert = await inspectCert(signedCert);
    expect(cert.criticalOptions).toEqual(['force-command internal-sftp']);
    expect(cert.extensions).toEqual([]);
    await expect(issueCertificate({ ...base, criticalOptions: { 'force-command': '/bin/bash' } })).rejects.toMatchObject({ statusCode: 400 });
    await expect(
      issueCertificate({ ...base, criticalOptions: { 'force-command': 'internal-sftp' }, extensions: { 'permit-pty': '' } })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  live('HTTP: POST /api/access-requests accepts accessType; the token page shows it; policies take filesOnly', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/access-requests', accessRequestsRouter);
    app.use('/api/approvals', approvalsRouter);
    app.use('/api/policies', policiesRouter);
    app.use(errorHandler);
    const jwt = generateAccessToken({ userId: member.id, orgId: org.id });

    const bad = await request(app)
      .post('/api/access-requests')
      .set('Authorization', `Bearer ${jwt}`)
      .send({ serverId: servers.shell.id, reason: 'Pull the nightly export', requestedDuration: 3600, accessType: 'ROOT' });
    expect(bad.status).toBe(400);

    const res = await request(app)
      .post('/api/access-requests')
      .set('Authorization', `Bearer ${jwt}`)
      .send({ serverId: servers.reviewed.id, reason: 'Pull the nightly export', requestedDuration: 3600, accessType: 'FILES_ONLY' });
    expect(res.status).toBe(201);
    expect(res.body.data.accessRequest.accessType).toBe('FILES_ONLY');

    const list = await request(app).get('/api/access-requests?tab=mine').set('Authorization', `Bearer ${jwt}`);
    expect(list.body.data.items.find((r) => r.id === res.body.data.accessRequest.id).accessType).toBe('FILES_ONLY');

    const { rawToken } = await inviteService.createResourceToken(manager.id, inviteService.TOKEN_TYPES.ACCESS_APPROVAL, res.body.data.accessRequest.id, 1);
    const page = await request(app).get(`/api/approvals/${rawToken}`);
    expect(page.status).toBe(200);
    expect(JSON.stringify(page.body.data)).toContain('"accessType":"FILES_ONLY"');
    await prisma.accessRequest.update({ where: { id: res.body.data.accessRequest.id }, data: { status: 'REVOKED' } });

    const admin = await createTestUser(org.id, { role: 'super_admin', name: 'FO Admin' });
    const adminJwt = generateAccessToken({ userId: admin.id, orgId: org.id });
    const created = await request(app)
      .post('/api/policies')
      .set('Authorization', `Bearer ${adminJwt}`)
      .send({ name: 'fo-http', effect: 'ALLOW', maxSessionDuration: 3600, filesOnly: true });
    expect(created.status).toBe(201);
    const policy = created.body.data.policy || created.body.data;
    expect(policy.filesOnly).toBe(true);
    const updated = await request(app)
      .put(`/api/policies/${policy.id}`)
      .set('Authorization', `Bearer ${adminJwt}`)
      .send({ filesOnly: false });
    expect(updated.status).toBe(200);
    const got = await request(app).get(`/api/policies/${policy.id}`).set('Authorization', `Bearer ${adminJwt}`);
    expect((got.body.data.policy || got.body.data).filesOnly).toBe(false);
  });
});
