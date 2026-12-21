import { useCallback, useEffect, useRef, useState } from 'react';
import {
  openFilesSession,
  listFilesSessions,
  keepAliveFilesSession,
  closeFilesSession,
} from '@/services/filesSessionService';
import { getSessionRecovery } from '@/services/terminalService';

export const KEEPALIVE_MS = 60 * 1000;

const errStatus = (err) => err?.response?.status ?? null;
const errCode = (err) => err?.response?.data?.error?.code ?? null;

/** The session is gone (ended, unknown, someone else's) — not a network blip. */
export function isEndedError(err) {
  const code = errCode(err);
  return (
    code === 'SESSION_NOT_FOUND' ||
    code === 'SESSION_ENDED' ||
    code === 'SESSION_FORBIDDEN' ||
    errStatus(err) === 404 ||
    errStatus(err) === 410
  );
}

/** Backend end reasons → the page's wording keys (lib/files/rail endReasonCopy). */
export function normalizeEndReason(reason) {
  if (!reason) return 'ended';
  if (reason === 'idle' || reason === 'idle_timeout') return 'idle';
  if (reason === 'expired' || reason === 'access_expired') return 'expired';
  if (reason === 'revoked') return 'revoked';
  if (reason === 'terminated') return 'terminated';
  if (reason === 'closed' || reason === 'exit') return 'closed';
  return reason;
}

async function lookUpEndReason(id, err) {
  const fromError = err?.response?.data?.error?.details?.endReason || err?.response?.data?.error?.details?.reason;
  if (fromError) return normalizeEndReason(fromError);
  try {
    const rec = await getSessionRecovery(id);
    return normalizeEndReason(rec?.endReason);
  } catch {
    return 'ended';
  }
}

/**
 * useFilesSessions — the caller's open Files sessions for the Files page.
 *
 * - Loads `GET /files/sessions` on mount (sessions survive a reload).
 * - Sends a keep-alive for every open session once a minute while the page
 *   is visible (and straight away when it becomes visible again), so the
 *   idle timeout only ends sessions nobody is looking at.
 * - A session that ends (keep-alive 404, access expiry passing, a file call
 *   saying "session ended") moves to `ended` with its reason, so the page
 *   can offer Reconnect instead of failing silently.
 */
export default function useFilesSessions({ keepAliveMs = KEEPALIVE_MS } = {}) {
  const [sessions, setSessions] = useState([]);
  const [ended, setEnded] = useState({}); // id → { reason, session }
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const refresh = useCallback(async () => {
    try {
      const list = await listFilesSessions();
      setSessions((prev) => {
        // Keep sessions we just opened if the list raced ahead of them.
        const ids = new Set(list.map((s) => s.id));
        return [...list, ...prev.filter((s) => !ids.has(s.id) && s.__local)];
      });
      setLoadError(null);
    } catch (err) {
      setLoadError(err);
    } finally {
      setLoaded(true);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const markEnded = useCallback(async (id, reasonOrError) => {
    const session = sessionsRef.current.find((s) => s.id === id);
    if (!session) return;
    setSessions((prev) => (prev.some((s) => s.id === id) ? prev.filter((s) => s.id !== id) : prev));
    const reason =
      typeof reasonOrError === 'string' ? normalizeEndReason(reasonOrError) : await lookUpEndReason(id, reasonOrError);
    setEnded((prev) => ({ ...prev, [id]: { reason, session } }));
  }, []);

  const open = useCallback(async (body) => {
    const session = await openFilesSession(body);
    if (session?.id) {
      setSessions((prev) => [...prev.filter((s) => s.id !== session.id), { ...session, __local: true }]);
    }
    return session;
  }, []);

  const close = useCallback(async (id) => {
    try {
      await closeFilesSession(id);
    } catch (err) {
      if (!isEndedError(err)) throw err;
    }
    setSessions((prev) => prev.filter((s) => s.id !== id));
    setEnded((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  const forget = useCallback((id) => {
    setEnded((prev) => {
      const { [id]: _drop, ...rest } = prev;
      return rest;
    });
  }, []);

  const keepAliveAll = useCallback(async () => {
    const now = Date.now();
    for (const s of sessionsRef.current) {
      if (s.endsAt && new Date(s.endsAt).getTime() <= now) {
        markEnded(s.id, 'expired');
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      await keepAliveFilesSession(s.id)
        .then((res) => {
          if (res && (res.endsAt !== undefined || res.idleEndsAt !== undefined)) {
            setSessions((prev) =>
              prev.map((x) => (x.id === s.id ? { ...x, endsAt: res.endsAt ?? x.endsAt, idleEndsAt: res.idleEndsAt } : x))
            );
          }
        })
        .catch((err) => {
          if (isEndedError(err)) markEnded(s.id, err);
        });
    }
  }, [markEnded]);

  const hasSessions = sessions.length > 0;
  useEffect(() => {
    if (!hasSessions) return undefined;
    const tick = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') keepAliveAll();
    };
    const timer = setInterval(tick, keepAliveMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible') tick();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [hasSessions, keepAliveAll, keepAliveMs]);

  return { sessions, ended, loaded, loadError, refresh, open, close, markEnded, forget, keepAliveAll };
}
