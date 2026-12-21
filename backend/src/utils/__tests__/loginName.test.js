/**
 * Login names (Server.sshUser, policy allowedPrincipals) — review #8: a value
 * starting with "-" reaches native ssh/sftp/scp command lines as an option.
 * Validated on create/update only; rows already stored keep working.
 */

import prisma from '../../config/db.js';
import { isValidLoginName, assertLoginName, assertLoginNames } from '../loginName.js';
import { createServer, updateServer, bulkUpdate } from '../../services/serverService.js';
import { create as createPolicy, update as updatePolicy } from '../../services/policyService.js';
import { dbReachable, createTestOrg, cleanupOrg } from '../../services/__tests__/testDbHelper.js';

describe('isValidLoginName', () => {
  test.each(['root', 'ubuntu', 'ec2-user', 'svc_deploy', 'first.last', '_apt', 'MACHINE$', 'Administrator', 'a'.repeat(64)])(
    '%s is accepted',
    (v) => expect(isValidLoginName(v)).toBe(true)
  );
  test.each([
    '-oProxyCommand=touch /tmp/x',
    '-l',
    'ubu ntu',
    'root\n',
    'a@b',
    'a:b',
    'a/b',
    '$root',
    '1user',
    'us$er',
    'DOMAIN\\user',
    '',
    'a'.repeat(65),
  ])('%j is refused', (v) => expect(isValidLoginName(v)).toBe(false));

  test('assert helpers: empty passes unless required; arrays checked item by item', () => {
    expect(() => assertLoginName(undefined, 'sshUser')).not.toThrow();
    expect(() => assertLoginName('', 'sshUser')).not.toThrow();
    expect(() => assertLoginName('', 'sshUser', { allowEmpty: false })).toThrow(/required/);
    expect(() => assertLoginName('-x', 'sshUser')).toThrow(expect.objectContaining({ statusCode: 400, code: 'INVALID_LOGIN_NAME' }));
    expect(() => assertLoginNames(['ubuntu', 'ops'], 'allowedPrincipals')).not.toThrow();
    expect(() => assertLoginNames(['ubuntu', '-oX'], 'allowedPrincipals')).toThrow(/allowedPrincipals/);
    expect(() => assertLoginNames(['ubuntu', ''], 'allowedPrincipals')).toThrow();
  });
});

describe('servers and policies validate login names on write only (live DB)', () => {
  let reachable = false;
  let org;
  let customer;

  beforeAll(async () => {
    reachable = await dbReachable();
    if (!reachable) return;
    org = await createTestOrg();
    customer = await prisma.customer.create({ data: { orgId: org.id, name: 'Login Co', slug: `login-${Date.now()}` } });
  });

  afterAll(async () => {
    if (!reachable || !org) return;
    await prisma.policySubject.deleteMany({ where: { policy: { orgId: org.id } } });
    await prisma.accessPolicy.deleteMany({ where: { orgId: org.id } });
    await prisma.server.deleteMany({ where: { orgId: org.id } });
    await prisma.customer.deleteMany({ where: { orgId: org.id } });
    await cleanupOrg(org.id);
  });

  test('server: bad sshUser refused on create, update and bulk update; an old odd value keeps working', async () => {
    if (!reachable) return;
    await expect(
      createServer(org.id, customer.id, { hostname: 'bad-user', ipAddress: '10.8.0.1', sshUser: '-oProxyCommand=id' })
    ).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_LOGIN_NAME' });

    const ok = await createServer(org.id, customer.id, { hostname: 'good-user', ipAddress: '10.8.0.2', sshUser: 'ec2-user' });
    await expect(updateServer(org.id, ok.id, { sshUser: 'two words' })).rejects.toMatchObject({ code: 'INVALID_LOGIN_NAME' });
    await expect(bulkUpdate(org.id, [ok.id], { sshUser: '-x' })).rejects.toMatchObject({ code: 'INVALID_LOGIN_NAME' });

    // A row written before the rule (e.g. by an older version or a seed).
    const legacy = await prisma.server.create({
      data: { orgId: org.id, customerId: customer.id, hostname: 'legacy', ipAddress: '10.8.0.3', sshUser: 'DOMAIN\\ops' },
    });
    const updated = await updateServer(org.id, legacy.id, { displayName: 'Legacy box', sshUser: 'DOMAIN\\ops' });
    expect(updated.displayName).toBe('Legacy box');
    expect(updated.sshUser).toBe('DOMAIN\\ops');
  });

  test('policy: bad principal refused on create and when added on update; kept old ones still accepted', async () => {
    if (!reachable) return;
    const base = { name: 'p', effect: 'ALLOW', maxSessionDuration: 3600 };
    await expect(createPolicy(org.id, { ...base, name: 'bad', allowedPrincipals: ['ubuntu', '-oProxyCommand=id'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_LOGIN_NAME',
    });
    const p = await createPolicy(org.id, { ...base, name: 'good', allowedPrincipals: ['ubuntu'] });
    await expect(updatePolicy(org.id, p.id, { allowedPrincipals: ['ubuntu', 'bad name'] })).rejects.toMatchObject({
      code: 'INVALID_LOGIN_NAME',
    });

    const legacy = await prisma.accessPolicy.create({
      data: { orgId: org.id, name: 'legacy', effect: 'ALLOW', maxSessionDuration: 3600, allowedPrincipals: ['DOMAIN\\ops'] },
    });
    const kept = await updatePolicy(org.id, legacy.id, { allowedPrincipals: ['DOMAIN\\ops', 'ubuntu'] });
    expect(kept.allowedPrincipals).toEqual(['DOMAIN\\ops', 'ubuntu']);
  });
});
