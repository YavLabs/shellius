/**
 * Moving a server to another customer ends the live sessions on it (terminal,
 * Files and RDP) of every user who can no longer see it under the new
 * customer. A session was only scope-checked when it was opened, so without
 * this a scoped user kept working on a server that had left their scope.
 *
 * Live DB (skips without Postgres).
 */

import prisma from '../../config/db.js';
import * as hub from '../terminalHub.js';
import * as sessionService from '../sessionService.js';
import * as serverService from '../serverService.js';
import { assignUserScope } from '../userService.js';
import { UNSCOPED } from '../../lib/scope.js';
import { FakeSftp, FakeClient, FakeStream, makeRemoteRoot } from './fakeSftp.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from './testDbHelper.js';

hub.stopExpiryWatcher();

let reachable = false;
let org;
let custA;
let custB;

const live = (name, fn) =>
  test(name, async () => {
    if (!reachable) return;
    await fn();
  });

let serverSeq = 0;
async function makeServer(customerId) {
  serverSeq += 1;
  return serverService.createServer(
    org.id,
    customerId,
    {
      hostname: `move-${Date.now()}-${serverSeq}`,
      ipAddress: `10.9.0.${serverSeq}`,
      protocol: 'ssh',
      environment: 'dev',
      sshUser: 'ubuntu',
    },
    UNSCOPED
  );
}

/** A live terminal and Files session (hub) plus an RDP row for `user` on `server`. */
async function liveSessions(user, server) {
  const ids = [];
  for (const kind of ['terminal', 'files']) {
    const row = await sessionService.create({
      orgId: org.id,
      userId: user.id,
      serverId: server.id,
      sessionType: kind === 'files' ? 'SFTP' : 'SSH',
      authMethod: 'certificate',
      targetHost: server.ipAddress,
      targetPort: 22,
      targetUser: 'ubuntu',
      metadata: { kind },
    });
    hub.create({
      kind,
      id: row.id,
      orgId: org.id,
      userId: user.id,
      client: new FakeClient(new FakeSftp(await makeRemoteRoot())),
      stream: kind === 'files' ? null : new FakeStream(),
      rows: 24,
      cols: 80,
      meta: { targetHost: server.ipAddress, targetPort: 22, targetUser: 'ubuntu', authMethod: 'certificate', serverId: server.id },
      fileTransfer: { mode: 'FULL' },
    });
    ids.push(row.id);
  }
  const rdp = await sessionService.create({
    orgId: org.id,
    userId: user.id,
    serverId: server.id,
    sessionType: 'RDP',
    authMethod: 'certificate',
    targetHost: server.ipAddress,
    targetPort: 3389,
    targetUser: 'Administrator',
  });
  ids.push(rdp.id);
  return ids;
}

async function statusOf(id) {
  for (let i = 0; i < 500; i += 1) {
    const row = await prisma.session.findUnique({ where: { id } });
    if (row.status !== 'ACTIVE') return { status: row.status, reason: row.metadata?.endReason };
    await new Promise((r) => setTimeout(r, 10));
  }
  return { status: 'ACTIVE', reason: null };
}

beforeAll(async () => {
  reachable = await dbReachable();
  if (!reachable) {
    console.warn('[skip] serverMoveEndsSessions: no live DB');
    return;
  }
  org = await createTestOrg();
  custA = await prisma.customer.create({ data: { orgId: org.id, name: 'Move A', slug: `ma-${Date.now()}` } });
  custB = await prisma.customer.create({ data: { orgId: org.id, name: 'Move B', slug: `mb-${Date.now()}` } });
});

afterAll(async () => {
  if (!reachable || !org) return;
  await hub.endAll('shutdown');
  await prisma.userCustomerScope.deleteMany({ where: { user: { orgId: org.id } } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await prisma.server.deleteMany({ where: { orgId: org.id } });
  await prisma.customer.deleteMany({ where: { orgId: org.id } });
  await cleanupOrg(org.id);
});

describe('moving a server to another customer ends sessions that lost scope', () => {
  live('only users who can no longer see the server lose their terminal, Files and RDP sessions', async () => {
    const server = await makeServer(custA.id);
    const onlyA = await createTestUser(org.id, { role: 'member', name: 'Only A' });
    await assignUserScope(org.id, onlyA.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id] }, null);
    const both = await createTestUser(org.id, { role: 'member', name: 'A and B' });
    await assignUserScope(org.id, both.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id, custB.id] }, null);
    const admin = await createTestUser(org.id, { role: 'admin', name: 'Unscoped' });

    const lost = await liveSessions(onlyA, server);
    const kept = [...(await liveSessions(both, server)), ...(await liveSessions(admin, server))];

    const res = await serverService.bulkUpdate(org.id, [server.id], { customerId: custB.id }, UNSCOPED);
    expect(res.updated).toBe(1);

    // Hub sessions end as ENDED (like any scope change), RDP rows as TERMINATED.
    for (const id of lost) {
      const st = await statusOf(id);
      expect(st.status).not.toBe('ACTIVE');
      expect(st.reason).toBe('scope_changed');
    }
    for (const id of kept) {
      const row = await prisma.session.findUnique({ where: { id } });
      expect(row.status).toBe('ACTIVE');
    }
    expect(hub.list(onlyA.id, org.id, { kind: 'terminal' })).toHaveLength(0);
    expect(hub.list(onlyA.id, org.id, { kind: 'files' })).toHaveLength(0);
    expect(hub.list(both.id, org.id, { kind: 'terminal' })).toHaveLength(1);
    expect(hub.list(admin.id, org.id, { kind: 'files' })).toHaveLength(1);
  });

  live('a bulk update that keeps the customer (or changes something else) ends nothing', async () => {
    const server = await makeServer(custA.id);
    const onlyA = await createTestUser(org.id, { role: 'member', name: 'Stays A' });
    await assignUserScope(org.id, onlyA.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id] }, null);
    const ids = await liveSessions(onlyA, server);

    await serverService.bulkUpdate(org.id, [server.id], { customerId: custA.id }, UNSCOPED);
    await serverService.bulkUpdate(org.id, [server.id], { environment: 'staging' }, UNSCOPED);

    for (const id of ids) {
      const row = await prisma.session.findUnique({ where: { id } });
      expect(row.status).toBe('ACTIVE');
    }
  });
});
