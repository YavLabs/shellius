/**
 * Left rail of the Files page: which servers go in which section.
 *
 *   Connected      open Files sessions (incl. Quick Connect, which has no server)
 *   Available      active access, no Files session yet
 *   Pending        an access request is waiting for approval
 *   Other servers  everything else (Request access)
 *
 * Pure, unit tested. RDP servers are left out: Files is SFTP only.
 */

export const isRdpServer = (server, intent) =>
  intent?.protocol === 'RDP' || String(server?.protocol || '').toLowerCase() === 'rdp';

export const serverLabel = (server) => server?.displayName || server?.hostname || server?.name || 'Server';

export function sessionLabel(session) {
  if (session?.server) return serverLabel(session.server);
  if (session?.label) return session.label;
  if (session?.host) return session.username ? `${session.username}@${session.host}` : session.host;
  return 'Files session';
}

const matches = (query, ...fields) => {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return true;
  return fields.some((f) => String(f || '').toLowerCase().includes(q));
};

/**
 * @param {object} args
 * @param {object[]} args.servers    onboarded servers (serverService.listServers items)
 * @param {object}   args.intents    { [serverId]: intent }
 * @param {object[]} args.sessions   open Files sessions (hub public shape)
 * @param {string}   [args.query]    host search
 * @returns {{ connected, available, pending, other }}
 */
export function railSections({ servers = [], intents = {}, sessions = [], query = '' }) {
  const sessionByServer = new Map();
  const connected = [];
  for (const s of sessions) {
    const sid = s.server?.id || s.serverId || null;
    if (sid) sessionByServer.set(sid, s);
    const server = sid ? servers.find((x) => x.id === sid) || s.server : null;
    if (matches(query, sessionLabel(s), s.host, server?.hostname, server?.ipAddress)) {
      connected.push({ session: s, server, label: sessionLabel(s) });
    }
  }
  const available = [];
  const pending = [];
  const other = [];
  for (const server of servers) {
    const intent = intents[server.id];
    if (isRdpServer(server, intent) || sessionByServer.has(server.id)) continue;
    if (!matches(query, serverLabel(server), server.hostname, server.ipAddress)) continue;
    const row = { server, intent: intent || null, label: serverLabel(server) };
    if (intent?.hasActiveAccess) available.push(row);
    else if (intent?.hasPendingRequest) pending.push(row);
    else other.push(row);
  }
  return { connected, available, pending, other };
}

/** Pending → active transitions between two intent snapshots (auto-open those). */
export function newlyApproved(prevIntents, nextIntents) {
  return Object.keys(nextIntents || {}).filter(
    (id) => prevIntents?.[id]?.hasPendingRequest && !prevIntents[id].hasActiveAccess && nextIntents[id]?.hasActiveAccess
  );
}

/** Remaining time "1 h 20 min left" / "12 min left" / "< 1 min left" (null if unknown). */
export function timeLeftLabel(endsAt, now = Date.now()) {
  if (!endsAt) return null;
  const ms = new Date(endsAt).getTime() - now;
  if (!Number.isFinite(ms)) return null;
  if (ms <= 0) return 'expired';
  const min = Math.floor(ms / 60000);
  if (min < 1) return '< 1 min left';
  if (min < 60) return `${min} min left`;
  const h = Math.floor(min / 60);
  const rest = min % 60;
  return rest ? `${h} h ${rest} min left` : `${h} h left`;
}

const END_REASONS = {
  idle: { title: 'Disconnected after inactivity', body: 'This Files session ended because there was no file activity for a while.' },
  expired: { title: 'Access expired', body: 'The access window for this server has ended. Request access again to continue.' },
  revoked: { title: 'Access revoked', body: 'An administrator revoked this access. Request access again if you still need it.' },
  terminated: { title: 'Session terminated', body: 'An administrator ended this session.' },
  closed: { title: 'Session closed', body: 'This Files session was closed.' },
  scope_changed: {
    title: 'Access changed',
    body: 'Your customer access was changed, so open sessions were ended. Reconnect if this server is still yours to use.',
  },
};

/** Copy for the "session ended" state, by end reason. */
export function endReasonCopy(reason) {
  return END_REASONS[reason] || { title: 'Session ended', body: 'This Files session is no longer available.' };
}

/** Can the user get straight back in with the same access request? */
export const canReconnectAfter = (reason) => reason !== 'expired' && reason !== 'revoked';
