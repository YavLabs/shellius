import { describe, it, expect } from 'vitest';
import { railSections, newlyApproved, timeLeftLabel, endReasonCopy, canReconnectAfter, sessionLabel } from './rail';

const servers = [
  { id: 's1', displayName: 'dev-demos-02', hostname: 'dev2', ipAddress: '10.0.0.2' },
  { id: 's2', hostname: 'demo-prod-01' },
  { id: 's3', hostname: 'thg-prod-01' },
  { id: 's4', hostname: 'win-01', protocol: 'rdp' },
  { id: 's5', hostname: 'other-01' },
];
const intents = {
  s1: { hasActiveAccess: true, activeRequestId: 'r1' },
  s2: { hasActiveAccess: true, activeRequestId: 'r2' },
  s3: { hasPendingRequest: true, pendingRequestId: 'r3' },
  s4: { hasActiveAccess: true, protocol: 'RDP' },
};
const sessions = [
  { id: 'fs1', server: { id: 's1', displayName: 'dev-demos-02' } },
  { id: 'fs2', server: null, host: '192.168.1.9', username: 'root' },
];

describe('railSections', () => {
  it('puts each server in one section and leaves RDP out', () => {
    const r = railSections({ servers, intents, sessions });
    expect(r.connected.map((c) => c.label)).toEqual(['dev-demos-02', 'root@192.168.1.9']);
    expect(r.available.map((x) => x.server.id)).toEqual(['s2']);
    expect(r.pending.map((x) => x.server.id)).toEqual(['s3']);
    expect(r.other.map((x) => x.server.id)).toEqual(['s5']);
  });

  it('host search filters every section by name, hostname or IP', () => {
    const r = railSections({ servers, intents, sessions, query: 'prod' });
    expect(r.connected).toEqual([]);
    expect(r.available.map((x) => x.server.id)).toEqual(['s2']);
    expect(r.pending.map((x) => x.server.id)).toEqual(['s3']);
    expect(railSections({ servers, intents, sessions, query: '10.0.0' }).connected.length).toBe(1);
  });

  it('a server with no intent loaded yet is "other"', () => {
    const r = railSections({ servers: [{ id: 'x', hostname: 'x' }], intents: {}, sessions: [] });
    expect(r.other.length).toBe(1);
  });
});

describe('rail helpers', () => {
  it('detects pending → approved', () => {
    expect(
      newlyApproved({ a: { hasPendingRequest: true }, b: { hasPendingRequest: true } }, { a: { hasActiveAccess: true }, b: { hasPendingRequest: true } })
    ).toEqual(['a']);
  });

  it('time left', () => {
    const now = Date.parse('2026-12-21T10:00:00Z');
    expect(timeLeftLabel('2026-12-21T11:20:00Z', now)).toBe('1 h 20 min left');
    expect(timeLeftLabel('2026-12-21T12:00:00Z', now)).toBe('2 h left');
    expect(timeLeftLabel('2026-12-21T10:12:00Z', now)).toBe('12 min left');
    expect(timeLeftLabel('2026-12-21T10:00:30Z', now)).toBe('< 1 min left');
    expect(timeLeftLabel('2026-12-21T09:00:00Z', now)).toBe('expired');
    expect(timeLeftLabel(null, now)).toBeNull();
  });

  it('end reasons', () => {
    expect(endReasonCopy('idle').title).toMatch(/inactivity/);
    expect(endReasonCopy('weird').title).toBe('Session ended');
    expect(endReasonCopy('scope_changed').title).toBe('Access changed');
    expect(canReconnectAfter('scope_changed')).toBe(true);
    expect(canReconnectAfter('idle')).toBe(true);
    expect(canReconnectAfter('expired')).toBe(false);
    expect(canReconnectAfter('revoked')).toBe(false);
    expect(sessionLabel({ label: 'L' })).toBe('L');
  });
});
