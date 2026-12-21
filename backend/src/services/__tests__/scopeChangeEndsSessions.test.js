/**
 * Security review #2, finding 6: an open session (terminal or Files) was only
 * scope-checked when it was opened, so a change of customer scope ends the
 * user's live sessions — like a role change — whether it comes from the
 * user's own scope, a group's scope, or leaving a group.
 *
 * Live DB (skips without Postgres).
 */

import prisma from '../../config/db.js';
import * as hub from '../terminalHub.js';
import * as sessionService from '../sessionService.js';
import { assignUserScope, updateUser } from '../userService.js';
import { assignGroupScope, addMember, removeMember } from '../groupService.js';
import { FakeSftp, FakeClient, FakeStream, makeRemoteRoot } from './fakeSftp.js';
import { dbReachable, createTestOrg, createTestUser, cleanupOrg } from './testDbHelper.js';

hub.stopExpiryWatcher();

let reachable = false;
let org;
let custA;
let custB;
let group;

const live = (name, fn) =>
  test(name, async () => {
    if (!reachable) return;
    await fn();
  });

/** One live terminal and one live Files session for `user`. */
async function liveSessions(user) {
  const ids = [];
  for (const kind of ['terminal', 'files']) {
    const row = await sessionService.create({
      orgId: org.id,
      userId: user.id,
      sessionType: kind === 'files' ? 'SFTP' : 'SSH',
      authMethod: 'certificate',
      targetHost: '10.0.0.1',
      targetPort: 22,
      targetUser: 'u',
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
      meta: { targetHost: '10.0.0.1', targetPort: 22, targetUser: 'u', authMethod: 'certificate' },
      fileTransfer: { mode: 'FULL' },
    });
    ids.push(row.id);
  }
  return ids;
}

const liveCount = (user) => hub.list(user.id, org.id, { kind: 'terminal' }).length + hub.list(user.id, org.id, { kind: 'files' }).length;

async function endReason(id) {
  for (let i = 0; i < 500; i += 1) {
    const row = await prisma.session.findUnique({ where: { id } });
    if (row.status !== 'ACTIVE') return row.metadata?.endReason;
    await new Promise((r) => setTimeout(r, 10));
  }
  return null;
}

beforeAll(async () => {
  reachable = await dbReachable();
  if (!reachable) {
    console.warn('[skip] scopeChangeEndsSessions: no live DB');
    return;
  }
  org = await createTestOrg();
  custA = await prisma.customer.create({ data: { orgId: org.id, name: 'Scope A', slug: `sa-${Date.now()}` } });
  custB = await prisma.customer.create({ data: { orgId: org.id, name: 'Scope B', slug: `sb-${Date.now()}` } });
  group = await prisma.group.create({ data: { orgId: org.id, name: `scope-g-${Date.now()}` } });
});

afterAll(async () => {
  if (!reachable || !org) return;
  await hub.endAll('shutdown');
  await prisma.groupCustomerScope.deleteMany({ where: { group: { orgId: org.id } } });
  await prisma.groupMembership.deleteMany({ where: { group: { orgId: org.id } } });
  await prisma.group.deleteMany({ where: { orgId: org.id } });
  await prisma.userCustomerScope.deleteMany({ where: { user: { orgId: org.id } } });
  await prisma.session.deleteMany({ where: { orgId: org.id } });
  await prisma.customer.deleteMany({ where: { orgId: org.id } });
  await cleanupOrg(org.id);
});

describe('customer scope changes end live sessions (finding 6)', () => {
  live("a user's own scope change ends their terminal and Files sessions; an unchanged one does not", async () => {
    const u = await createTestUser(org.id, { role: 'member', name: 'Scoped One' });
    await assignUserScope(org.id, u.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id, custB.id] }, null);
    const ids = await liveSessions(u);
    // Same scope again: nothing ends.
    await assignUserScope(org.id, u.id, { accessScope: 'CUSTOMERS', customerIds: [custB.id, custA.id] }, null);
    expect(liveCount(u)).toBe(2);
    // Narrowed: both kinds end.
    await assignUserScope(org.id, u.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id] }, null);
    expect(liveCount(u)).toBe(0);
    for (const id of ids) expect(await endReason(id)).toBe('scope_changed');
  });

  live("a group's scope change ends its CUSTOMERS-scoped members' sessions only", async () => {
    const scoped = await createTestUser(org.id, { role: 'member', name: 'Scoped Member', data: { accessScope: 'CUSTOMERS' } });
    const open = await createTestUser(org.id, { role: 'member', name: 'Unscoped Member' });
    await addMember(org.id, group.id, scoped.id, null);
    await addMember(org.id, group.id, open.id, null);
    await assignGroupScope(org.id, group.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id, custB.id] }, null);
    await liveSessions(scoped);
    await liveSessions(open);
    await assignGroupScope(org.id, group.id, { accessScope: 'CUSTOMERS', customerIds: [custA.id] }, null);
    expect(liveCount(scoped)).toBe(0);
    expect(liveCount(open)).toBe(2);
    await hub.endAllForUser(open.id, org.id, 'closed');
  });

  live('leaving a group (one membership, or the whole list) ends a scoped user\'s sessions', async () => {
    const u = await createTestUser(org.id, { role: 'member', name: 'Leaver', data: { accessScope: 'CUSTOMERS' } });
    await addMember(org.id, group.id, u.id, null);
    await liveSessions(u);
    await removeMember(org.id, group.id, u.id);
    expect(liveCount(u)).toBe(0);

    await addMember(org.id, group.id, u.id, null);
    await liveSessions(u);
    await updateUser(org.id, u.id, { groupIds: [] }, null);
    expect(liveCount(u)).toBe(0);
  });
});
