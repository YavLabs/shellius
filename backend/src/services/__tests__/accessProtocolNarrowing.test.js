/**
 * Security review #2 — access request checks shared by the web terminal,
 * Files sessions and key download:
 *
 *   1. an RDP approval never becomes SSH (WRONG_PROTOCOL): connectionTarget
 *      (terminal + files), generateSshCredentials, POST /:id/ssh-credentials
 *   5. a files-only grant without upload can't leave as a key / CLI
 *      credentials (FILES_ONLY_READ_ONLY); with FULL it can
 *   8. a policy made files-only after approval narrows the existing SHELL
 *      approval at use: terminal refused, certificate files-only, row
 *      narrowed and audited
 *
 * Live DB (skips without Postgres).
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
import errorHandler from '../../middleware/errorHandler.js';
import { generateAccessToken } from '../../utils/jwt.js';
import { generateSshCredentials, effectiveAccessType } from '../accessRequestService.js';
import * as target from '../connectionTarget.js';
import { generateCaKeyPair } from '../caService.js';
import { FILES_ONLY_MESSAGE } from '../fileTransferRules.js';
import { UNSCOPED } from '../../lib/scope.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from './testDbHelper.js';

const execFileAsync = promisify(execFile);

// eslint-disable-next-line no-extend-native
BigInt.prototype.toJSON = function toJSON() {
  return this.toString();
};

async function criticalOptionsOf(certText) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shellius-cert-inspect-'));
  try {
    const file = path.join(dir, 'c-cert.pub');
    await fs.writeFile(file, `${certText.trim()}\n`);
    const { stdout } = await execFileAsync('ssh-keygen', ['-L', '-f', file]);
    return stdout;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

let reachable = false;
let org;
let customer;
let member;
let jwt;
let both;
let policy;
const app = express();
app.use(express.json());
app.use('/api/access-requests', accessRequestsRouter);
app.use(errorHandler);

const live = (name, fn) =>
  test(name, async () => {
    if (!reachable) return;
    await fn();
  });

async function grant({ protocol = 'SSH', accessType = 'SHELL', fileTransferMode = 'FULL', requestedPrincipal = 'ubuntu' } = {}) {
  return prisma.accessRequest.create({
    data: {
      orgId: org.id,
      requesterId: member.id,
      serverId: both.id,
      reason: 'security review regression',
      requestedPrincipal,
      requestedDuration: 3600,
      protocol,
      status: 'APPROVED',
      approvedAt: new Date(),
      expiresAt: new Date(Date.now() + 3600_000),
      fileTransferMode,
      accessType,
    },
  });
}

const resolve = (purpose, requestId, principal) =>
  target.resolveTarget({
    purpose,
    userId: member.id,
    orgId: org.id,
    role: 'member',
    permissions: new Set(),
    scope: UNSCOPED,
    requestId,
    principal,
  });

beforeAll(async () => {
  reachable = await dbReachable();
  if (!reachable) {
    console.warn('[skip] accessProtocolNarrowing: no live DB');
    return;
  }
  org = await createTestOrg();
  await generateCaKeyPair(org.id, 'apn-ca');
  customer = await prisma.customer.create({ data: { orgId: org.id, name: 'APN Co', slug: `apn-${Date.now()}` } });
  member = await createTestUser(org.id, { role: 'member', name: 'APN Member' });
  jwt = generateAccessToken({ userId: member.id, orgId: org.id });
  both = await prisma.server.create({
    data: {
      orgId: org.id,
      customerId: customer.id,
      hostname: 'both.apn.internal',
      ipAddress: '10.78.0.1',
      environment: 'dev',
      protocol: 'both',
      sshUser: 'ubuntu',
      rdpUsername: 'Administrator',
      provisionStatus: 'provisioned',
    },
  });
  policy = await prisma.accessPolicy.create({
    data: {
      orgId: org.id,
      name: 'apn-allow',
      effect: 'ALLOW',
      targetServerIds: [both.id],
      allowedPrincipals: [],
      maxSessionDuration: 3600,
      autoApprove: true,
      allowKeyDownload: true,
      priority: 10,
      subjects: { create: [{ subjectType: 'USER', subjectId: member.id }] },
    },
  });
});

afterAll(async () => {
  if (!reachable || !org) return;
  await prisma.auditLog.deleteMany({ where: { orgId: org.id } });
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

describe('finding 1 — an RDP approval is never an SSH grant', () => {
  live('terminal and Files resolution refuse it with WRONG_PROTOCOL (ws 1008)', async () => {
    const rdp = await grant({ protocol: 'RDP', requestedPrincipal: 'Administrator' });
    for (const purpose of ['terminal', 'files']) {
      const err = await resolve(purpose, rdp.id, 'root').catch((e) => e);
      expect(err).toBeInstanceOf(target.ConnectError);
      expect(err).toMatchObject({ code: 'WRONG_PROTOCOL', httpStatus: 403, wsCode: 1008 });
    }
    // Nothing was signed.
    expect(await prisma.certificate.count({ where: { orgId: org.id, keyId: `ar-${rdp.id}` } })).toBe(0);
  });

  live('generateSshCredentials refuses it', async () => {
    const rdp = await grant({ protocol: 'RDP', requestedPrincipal: 'Administrator' });
    await expect(generateSshCredentials({ requestId: rdp.id, callerId: member.id, principalOverride: 'root' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'WRONG_PROTOCOL',
    });
  });

  live('POST /:id/ssh-credentials refuses it', async () => {
    const rdp = await grant({ protocol: 'RDP', requestedPrincipal: 'Administrator' });
    const res = await request(app).post(`/api/access-requests/${rdp.id}/ssh-credentials`).set('Authorization', `Bearer ${jwt}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('WRONG_PROTOCOL');
  });

  live('an SSH grant on the same server still resolves', async () => {
    const ssh = await grant();
    const r = await resolve('terminal', ssh.id);
    expect(r.sessionMeta).toMatchObject({ authMethod: 'certificate', accessType: 'SHELL' });
  });
});

describe('finding 5 — files-only without upload never leaves as a key', () => {
  live('DOWNLOAD and NONE → 403 FILES_ONLY_READ_ONLY; FULL → credentials', async () => {
    for (const mode of ['DOWNLOAD', 'NONE']) {
      const ar = await grant({ accessType: 'FILES_ONLY', fileTransferMode: mode });
      const res = await request(app).post(`/api/access-requests/${ar.id}/ssh-credentials`).set('Authorization', `Bearer ${jwt}`);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FILES_ONLY_READ_ONLY');
      expect(res.body.error.message).toMatch(/^Use the Files page in Shellius/);
    }
    const full = await grant({ accessType: 'FILES_ONLY', fileTransferMode: 'FULL' });
    const ok = await request(app).post(`/api/access-requests/${full.id}/ssh-credentials`).set('Authorization', `Bearer ${jwt}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.credentials.accessType).toBe('FILES_ONLY');
  });

  live('a SHELL grant in DOWNLOAD mode still downloads a key', async () => {
    const ar = await grant({ fileTransferMode: 'DOWNLOAD' });
    const res = await request(app).post(`/api/access-requests/${ar.id}/ssh-credentials`).set('Authorization', `Bearer ${jwt}`);
    expect(res.status).toBe(200);
  });
});

describe('finding 8 — a policy made files-only narrows existing SHELL approvals', () => {
  live('terminal refused, Files allowed, certificate files-only, row narrowed + audited', async () => {
    const ar = await grant();
    await prisma.accessPolicy.update({ where: { id: policy.id }, data: { filesOnly: true } });
    try {
      const err = await resolve('terminal', ar.id).catch((e) => e);
      expect(err).toMatchObject({ code: 'FILES_ONLY_ACCESS', wsCode: 4403, message: FILES_ONLY_MESSAGE });
      const row = await prisma.accessRequest.findUnique({ where: { id: ar.id } });
      expect(row.accessType).toBe('FILES_ONLY');
      const audit = await prisma.auditLog.findFirst({ where: { orgId: org.id, action: 'access_request.narrowed_files_only', resourceId: ar.id } });
      expect(audit.metadata).toMatchObject({ policyId: policy.id });

      const files = await resolve('files', ar.id);
      expect(files.sessionMeta.accessType).toBe('FILES_ONLY');
      expect(await criticalOptionsOf(files.connect.certificate)).toMatch(/force-command internal-sftp/);

      // Straight credential generation narrows too.
      const other = await grant();
      const creds = await generateSshCredentials({ requestId: other.id, callerId: member.id });
      expect(creds.accessType).toBe('FILES_ONLY');
      expect(await criticalOptionsOf(creds.certificate)).toMatch(/force-command internal-sftp/);
    } finally {
      await prisma.accessPolicy.update({ where: { id: policy.id }, data: { filesOnly: false } });
    }
    // Narrow only: turning the policy back does not widen the request again.
    expect(await effectiveAccessType(await prisma.accessRequest.findUnique({ where: { id: ar.id } }))).toBe('FILES_ONLY');
    const fresh = await grant();
    expect(await effectiveAccessType(fresh)).toBe('SHELL');
  });
});
