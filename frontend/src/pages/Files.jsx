import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { FolderOpen, KeyRound, Loader2, PanelLeft, RefreshCw, Unplug } from 'lucide-react';
import { TooltipProvider } from '@/components/ui/tooltip';
import RequestForm from '@/components/access-requests/RequestForm';
import FilesRail from '@/components/files/FilesRail';
import FilesBrowser from '@/components/files/FilesBrowser';
import FilesToast from '@/components/files/FilesToast';
import ConflictDialog from '@/components/files/ConflictDialog';
import StateMessage from '@/components/files/StateMessage';
import ActionButton from '@/components/files/ActionButton';
import { useAuth } from '@/context/AuthContext';
import { useQuickConnect } from '@/context/QuickConnectContext';
import { useTerminalWorkspace } from '@/context/TerminalWorkspaceContext';
import { useFilesUploads } from '@/context/FilesUploadsContext';
import useFilesSessions from '@/hooks/useFilesSessions';
import useConflictPrompt from '@/hooks/useConflictPrompt';
import { listServers } from '@/services/serverService';
import { getAccessIntent, getAccessIntents } from '@/services/accessRequestService';
import { listFiles } from '@/services/fileTransferService';
import { isServerOnboarded } from '@/lib/serverStatus';
import { fileErrorMessage } from '@/lib/fileTransfer';
import { DEFAULT_SORT } from '@/lib/files/entries';
import { browsersReducer, emptyBrowser } from '@/lib/files/browserState';
import { canReconnectAfter, endReasonCopy, newlyApproved, railSections, serverLabel, sessionLabel } from '@/lib/files/rail';
import { loadRecent, loadViewMode, pushRecent, saveRecent, saveViewMode } from '@/lib/files/prefs';
import { uniqueName } from '@/lib/files/conflicts';
import { cn } from '@/lib/utils';

const PENDING_POLL_MS = 15000;

async function intentsFor(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 50) {
    // eslint-disable-next-line no-await-in-loop
    Object.assign(out, await getAccessIntents(ids.slice(i, i + 50)));
  }
  return out;
}

const apiMessage = (err, fallback) => err?.response?.data?.error?.message || err?.message || fallback;

/**
 * Files — standalone web file manager over SFTP (2.2.0-files-page.md).
 *
 * Same access flow as Terminals (pick a server → open it if you have
 * access, otherwise request it), but no shell: a Files session is an SSH
 * connection with an SFTP channel only. Several servers can be open at once;
 * each keeps its own folder, selection and filter. Uploads live in
 * FilesUploadsContext (above the router), so they survive navigation.
 */
function Files() {
  const { user } = useAuth();
  const userId = user?.id;
  const { allowed: quickConnectAllowed, openQuickConnect } = useQuickConnect();
  const { openTab } = useTerminalWorkspace();
  const uploads = useFilesUploads();
  const fs = useFilesSessions();
  const { open: openFs, markEnded } = fs;
  const { stopSession, onUploaded } = uploads;
  const conflicts = useConflictPrompt();

  const [servers, setServers] = useState([]);
  const [intents, setIntents] = useState({});
  const [railQuery, setRailQuery] = useState('');
  const [railLoading, setRailLoading] = useState(true);
  const [railError, setRailError] = useState('');
  const [railOpen, setRailOpen] = useState(false);
  const [activeId, setActiveId] = useState(null);
  const [busyId, setBusyId] = useState('');
  const [requestTarget, setRequestTarget] = useState(null);
  const [browsers, dispatch] = useReducer(browsersReducer, {});
  const [view, setView] = useState(() => loadViewMode(userId));
  const [sort, setSort] = useState(DEFAULT_SORT);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [toast, setToast] = useState(null);
  const [live, setLive] = useState('');
  const [transfers, setTransfers] = useState({});
  const [recent, setRecent] = useState(() => loadRecent(userId));

  const reqs = useRef({});
  const requestedHere = useRef(new Set());
  const intentsRef = useRef(intents);
  intentsRef.current = intents;
  const pendingPath = useRef({}); // sessionId → path to open first (recent locations)

  const showToast = useCallback((t) => setToast({ id: Date.now(), tone: 'info', ...t }), []);
  const dismissToast = useCallback(() => setToast(null), []);
  const announce = useCallback((text) => {
    setLive('');
    setTimeout(() => setLive(text), 30);
  }, []);

  // ── Servers + intents for the rail ────────────────────────────────────────
  const loadServers = useCallback(async (query) => {
    setRailLoading(true);
    try {
      const data = await listServers({ page: 1, pageSize: query ? 50 : 100, search: query || undefined });
      const items = (data?.items || data || []).filter(isServerOnboarded);
      setServers(items);
      setRailError('');
      const map = await intentsFor(items.map((s) => s.id));
      setIntents((prev) => ({ ...prev, ...map }));
    } catch (err) {
      setRailError(apiMessage(err, 'Could not load servers.'));
    } finally {
      setRailLoading(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => loadServers(railQuery.trim()), railQuery ? 250 : 0);
    return () => clearTimeout(t);
  }, [railQuery, loadServers]);

  // ── Folder loading, per session ───────────────────────────────────────────
  const sessionsById = useMemo(() => new Map(fs.sessions.map((s) => [s.id, s])), [fs.sessions]);

  const rememberLocation = useCallback(
    (session, path) => {
      if (!session || !path) return;
      setRecent((prev) => {
        const next = pushRecent(prev, {
          serverId: session.server?.id || null,
          host: session.server ? null : session.host,
          label: sessionLabel(session),
          path,
          at: new Date().toISOString(),
        });
        saveRecent(userId, next);
        return next;
      });
    },
    [userId]
  );

  const load = useCallback(
    async (sessionId, path, { quiet = false } = {}) => {
      const req = (reqs.current[sessionId] = (reqs.current[sessionId] || 0) + 1);
      dispatch({ type: 'load', sessionId, req, quiet, path });
      try {
        const data = await listFiles(sessionId, path || undefined);
        dispatch({ type: 'loaded', sessionId, req, data });
        if (!quiet) rememberLocation(sessionsById.get(sessionId), data?.path);
      } catch (error) {
        dispatch({ type: 'failed', sessionId, req, error });
      }
    },
    [rememberLocation, sessionsById]
  );

  // Pick an active session once sessions are known; load its folder the first time.
  useEffect(() => {
    if (activeId && (sessionsById.has(activeId) || fs.ended[activeId])) return;
    if (fs.sessions[0]) setActiveId(fs.sessions[0].id);
  }, [activeId, sessionsById, fs.sessions, fs.ended]);

  useEffect(() => {
    if (!activeId || !sessionsById.has(activeId)) return;
    const b = browsers[activeId];
    if (!b || (!b.listing && !b.loading && !b.error && !b.req)) {
      const first = pendingPath.current[activeId];
      delete pendingPath.current[activeId];
      load(activeId, first);
    }
  }, [activeId, sessionsById, browsers, load]);

  // Uploads that finish into the folder on screen refresh it.
  const browsersRef = useRef(browsers);
  browsersRef.current = browsers;
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(
    () =>
      onUploaded((item) => {
        setTransfers((prev) => ({
          ...prev,
          [item.sessionId]: [
            { id: item.id, action: 'session.file.upload', path: item.path, size: item.size, at: new Date().toISOString() },
            ...(prev[item.sessionId] || []),
          ].slice(0, 50),
        }));
        const b = browsersRef.current[item.sessionId];
        if (b?.listing?.path === item.dir) loadRef.current(item.sessionId, item.dir, { quiet: true });
      }),
    [onUploaded]
  );

  // Uploads into a merged folder can still hit an existing file (409): ask.
  const askingRef = useRef(new Set());
  const filePolicy = useRef({}); // groupId → decision applied to all
  useEffect(() => {
    const waiting = uploads.items.filter((it) => it.state === 'conflict' && !askingRef.current.has(it.id));
    waiting.forEach(async (it) => {
      askingRef.current.add(it.id);
      const policyKey = it.groupId || `single:${it.id}`;
      let decision = filePolicy.current[policyKey];
      if (!decision) {
        const others = uploads.items.filter((x) => x.state === 'conflict' && x.id !== it.id && x.groupId && x.groupId === it.groupId).length;
        const res = await conflicts.ask({ kind: 'file', name: it.relPath || it.name, dir: it.dir, choices: ['replace', 'skip', 'keepBoth'], remaining: others });
        decision = res.decision;
        if (res.applyAll && it.groupId) filePolicy.current[policyKey] = decision;
      }
      if (decision === 'replace') uploads.overwrite(it.id);
      else if (decision === 'skip') uploads.skip(it.id);
      else {
        try {
          const listing = await listFiles(it.sessionId, it.dir);
          const name = uniqueName(it.name, (listing.entries || []).map((e) => e.name));
          uploads.rename(it.id, { name, path: `${it.dir.replace(/\/$/, '')}/${name}` });
        } catch (err) {
          showToast({ tone: 'error', text: fileErrorMessage(err, 'Could not pick a new name.') });
          uploads.skip(it.id);
        }
      }
      askingRef.current.delete(it.id);
    });
  }, [uploads.items]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Opening sessions ──────────────────────────────────────────────────────
  const openSession = useCallback(
    async (server, { requestId, initialPath } = {}) => {
      setBusyId(server.id);
      try {
        let rid = requestId;
        if (!rid) {
          // Re-check right before connecting: the rail's intents can be stale.
          const intent = await getAccessIntent(server.id);
          setIntents((prev) => ({ ...prev, [server.id]: intent }));
          if (!intent?.hasActiveAccess || !intent.activeRequestId) {
            if (intent?.hasPendingRequest) showToast({ text: `Access to ${serverLabel(server)} is still waiting for approval.` });
            else setRequestTarget(server);
            return null;
          }
          rid = intent.activeRequestId;
        }
        const session = await openFs({ requestId: rid });
        if (initialPath) pendingPath.current[session.id] = initialPath;
        setActiveId(session.id);
        setRailOpen(false);
        return session;
      } catch (err) {
        showToast({ tone: 'error', text: apiMessage(err, `Could not open ${serverLabel(server)}.`) });
        return null;
      } finally {
        setBusyId('');
      }
    },
    [openFs, showToast]
  );

  // Pending requests: poll; open the ones requested from this page when approved.
  const pendingIds = useMemo(
    () => Object.entries(intents).filter(([, i]) => i?.hasPendingRequest && !i.hasActiveAccess).map(([id]) => id),
    [intents]
  );
  useEffect(() => {
    if (pendingIds.length === 0) return undefined;
    const t = setInterval(async () => {
      try {
        const next = await intentsFor(pendingIds);
        const approved = newlyApproved(intentsRef.current, next);
        setIntents((prev) => ({ ...prev, ...next }));
        for (const id of approved) {
          const server = servers.find((s) => s.id === id);
          if (!server) continue;
          if (requestedHere.current.has(id)) {
            requestedHere.current.delete(id);
            showToast({ text: `Access to ${serverLabel(server)} approved. Opening…` });
            openSession(server, { requestId: next[id].activeRequestId });
          } else {
            showToast({ text: `Access to ${serverLabel(server)} approved.` });
          }
        }
      } catch {
        /* keep polling */
      }
    }, PENDING_POLL_MS);
    return () => clearInterval(t);
  }, [pendingIds, servers, openSession, showToast]);

  const onRequestCreated = (created) => {
    const server = requestTarget;
    setRequestTarget(null);
    if (!server || !created) return;
    if (created.status === 'APPROVED') {
      openSession(server, { requestId: created.id });
    } else {
      requestedHere.current.add(server.id);
      setIntents((prev) => ({ ...prev, [server.id]: { ...(prev[server.id] || {}), hasPendingRequest: true, pendingRequestId: created.id, hasActiveAccess: false } }));
      showToast({ text: `Request sent. ${serverLabel(server)} opens here once it is approved.` });
    }
  };

  const quickConnect = () =>
    openQuickConnect({
      purpose: 'files',
      onTicket: async ({ ticket }) => {
        try {
          const session = await openFs({ ticket });
          setActiveId(session.id);
          setRailOpen(false);
        } catch (err) {
          showToast({ tone: 'error', text: apiMessage(err, 'Could not open the Quick Connect session.') });
        }
      },
    });

  const closeSession = async (id) => {
    stopSession(id);
    try {
      await fs.close(id);
    } catch (err) {
      showToast({ tone: 'error', text: apiMessage(err, 'Could not close the session.') });
      return;
    }
    dispatch({ type: 'remove', sessionId: id });
    if (activeId === id) setActiveId(null);
  };

  const sessionGone = useCallback(
    (id, err) => {
      stopSession(id);
      markEnded(id, err);
    },
    [stopSession, markEnded]
  );

  const openRecent = async (r) => {
    const s = fs.sessions.find((x) => (r.serverId ? x.server?.id === r.serverId : !x.server && x.host === r.host));
    if (s) {
      setActiveId(s.id);
      setRailOpen(false);
      load(s.id, r.path);
      return;
    }
    const server = servers.find((x) => x.id === r.serverId);
    if (server) openSession(server, { initialPath: r.path });
    else showToast({ text: 'That server is not available right now.' });
  };

  const onView = (v) => {
    setView(v);
    saveViewMode(userId, v);
  };

  // ── Derived ───────────────────────────────────────────────────────────────
  const sections = useMemo(() => railSections({ servers, intents, sessions: fs.sessions, query: railQuery }), [servers, intents, fs.sessions, railQuery]);
  const endedRows = Object.entries(fs.ended).map(([id, e]) => ({ id, label: sessionLabel(e.session) }));
  const active = activeId ? sessionsById.get(activeId) : null;
  const endedActive = activeId ? fs.ended[activeId] : null;
  const activeLabel = active ? sessionLabel(active) : endedActive ? sessionLabel(endedActive.session) : 'Files';

  let main;
  if (active) {
    main = (
      <FilesBrowser
        key={active.id}
        session={active}
        label={activeLabel}
        browser={browsers[active.id] || emptyBrowser()}
        load={(p, o) => load(active.id, p, o)}
        select={(update) => dispatch({ type: 'select', sessionId: active.id, update })}
        setFilter={(value) => dispatch({ type: 'filter', sessionId: active.id, value })}
        view={view}
        onView={onView}
        sort={sort}
        onSort={setSort}
        detailsOpen={detailsOpen}
        onToggleDetails={() => setDetailsOpen((v) => !v)}
        uploads={uploads}
        ask={conflicts.ask}
        onSessionGone={(err) => sessionGone(active.id, err)}
        onOpenInTerminal={() =>
          openTab(
            { requestId: active.accessRequestId },
            {
              label: activeLabel,
              env: active.server?.environment,
              host: active.host,
              username: active.username,
              serverId: active.server?.id || null,
              accessRequestId: active.accessRequestId,
            }
          )
        }
        onToast={showToast}
        onAnnounce={announce}
        transfers={transfers[active.id] || []}
        recordTransfer={(t) =>
          setTransfers((prev) => ({
            ...prev,
            [active.id]: [{ id: `${Date.now()}-${Math.random()}`, at: new Date().toISOString(), ...t }, ...(prev[active.id] || [])].slice(0, 50),
          }))
        }
      />
    );
  } else if (endedActive) {
    const copy = endReasonCopy(endedActive.reason);
    const s = endedActive.session;
    const server = s.server ? servers.find((x) => x.id === s.server.id) || s.server : null;
    const canReconnect = canReconnectAfter(endedActive.reason) && !!s.accessRequestId;
    main = (
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card">
        <StateMessage
          icon={Unplug}
          title={copy.title}
          actions={
            <>
              {canReconnect && server && (
                <ActionButton
                  icon={RefreshCw}
                  label="Reconnect"
                  variant="primary"
                  onClick={async () => {
                    const ns = await openSession(server, { requestId: s.accessRequestId });
                    if (ns) fs.forget(activeId);
                  }}
                />
              )}
              {!canReconnect && server && (
                <ActionButton
                  icon={KeyRound}
                  label="Request access"
                  variant="primary"
                  onClick={() => {
                    fs.forget(activeId);
                    setRequestTarget(server);
                  }}
                />
              )}
              <ActionButton
                label="Dismiss"
                onClick={() => {
                  fs.forget(activeId);
                  setActiveId(null);
                }}
              />
            </>
          }
        >
          {copy.body}
        </StateMessage>
      </section>
    );
  } else {
    const nothingAtAll = !railLoading && servers.length === 0 && fs.sessions.length === 0;
    main = (
      <section className="flex min-w-0 flex-1 flex-col overflow-hidden rounded-lg border border-border bg-card">
        {!fs.loaded ? (
          <StateMessage icon={Loader2} spin title="Loading…" />
        ) : nothingAtAll ? (
          <StateMessage icon={FolderOpen} title="No servers yet">
            {quickConnectAllowed
              ? 'There are no servers you can request. Use Quick Connect to open a host by address.'
              : 'There are no servers you can request access to yet. Ask an administrator to add one.'}
          </StateMessage>
        ) : (
          <StateMessage
            icon={FolderOpen}
            title="Open a server to browse its files"
            actions={
              sections.available[0] ? (
                <ActionButton
                  variant="primary"
                  label={`Open ${sections.available[0].label}`}
                  onClick={() => openSession(sections.available[0].server)}
                />
              ) : sections.other[0] ? (
                <ActionButton icon={KeyRound} variant="primary" label="Request access" onClick={() => setRequestTarget(sections.other[0].server)} />
              ) : null
            }
          >
            {sections.available.length
              ? 'Pick a server under Available to open a Files session. No shell is started: you get SFTP only.'
              : sections.pending.length
                ? 'Your access request is waiting for approval. The server opens here as soon as it is approved.'
                : 'You have no active access. Request access to a server; from here the request defaults to files only.'}
          </StateMessage>
        )}
      </section>
    );
  }

  return (
    <TooltipProvider delayDuration={300}>
      <div className="relative flex h-full min-h-0 flex-col gap-2 p-3 pt-2">
        {/* Narrow screens: the rail collapses behind a button. */}
        <div className="flex items-center gap-2 md:hidden">
          <button
            type="button"
            onClick={() => setRailOpen((v) => !v)}
            aria-expanded={railOpen}
            aria-controls="files-rail"
            className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border bg-card px-2.5 text-xs font-medium text-foreground hover:bg-accent"
          >
            <PanelLeft className="h-3.5 w-3.5" aria-hidden="true" /> Servers
          </button>
          <span className="min-w-0 truncate text-sm font-medium text-foreground">{activeLabel}</span>
        </div>

        <div className="relative flex min-h-0 flex-1 gap-2">
          {railOpen && <div className="fixed inset-0 z-30 bg-background/60 md:hidden" aria-hidden="true" onClick={() => setRailOpen(false)} />}
          <div id="files-rail" className={cn('min-h-0 md:flex', railOpen ? 'absolute inset-y-0 left-0 z-40 flex shadow-xl' : 'hidden')}>
            <FilesRail
              query={railQuery}
              onQuery={setRailQuery}
              sections={sections}
              ended={endedRows}
              loading={railLoading}
              error={railError}
              activeId={activeId}
              busyId={busyId}
              onSelect={(id) => {
                setActiveId(id);
                setRailOpen(false);
              }}
              onClose={closeSession}
              onOpen={(server) => openSession(server)}
              onRequest={(server) => setRequestTarget(server)}
              onPending={(server) => showToast({ text: `Access to ${serverLabel(server)} is waiting for approval. It opens here once approved.` })}
              quickConnectAllowed={quickConnectAllowed}
              onQuickConnect={quickConnect}
              recent={recent}
              onRecent={openRecent}
            />
          </div>
          {main}
        </div>
      </div>

      {requestTarget && (
        <RequestForm
          open={!!requestTarget}
          initialServerId={requestTarget.id}
          filesPage
          onClose={() => setRequestTarget(null)}
          onSuccess={onRequestCreated}
        />
      )}
      <ConflictDialog prompt={conflicts.prompt} onAnswer={conflicts.answer} />
      <FilesToast toast={toast} onDismiss={dismissToast} />
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {live}
      </div>
    </TooltipProvider>
  );
}

export default Files;
