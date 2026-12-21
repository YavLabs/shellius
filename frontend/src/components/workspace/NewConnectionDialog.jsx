import { useEffect, useState } from 'react';
import { Zap, Terminal, Loader2, Search, Clock, Monitor, FolderOpen } from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '@/components/ui/tooltip';
import EnvironmentBadge from '@/components/shared/EnvironmentBadge';
import RequestForm from '@/components/access-requests/RequestForm';
import RunningSessionsList from '@/components/workspace/RunningSessionsList';
import { useTerminalWorkspace } from '@/context/TerminalWorkspaceContext';
import { useQuickConnect } from '@/context/QuickConnectContext';
import { listServers } from '@/services/serverService';
import { getAccessIntent, getAccessIntents, getAccessRequest } from '@/services/accessRequestService';
import { isServerOnboarded } from '@/lib/serverStatus';
import { cn } from '@/lib/utils';
import { getHistory, reconnectHistory } from '@/services/quickConnectService';

/**
 * NewConnectionDialog — the "+" tab-bar action. Running sessions not open in
 * a tab (Attach / Attach all), a search list of servers (Connect for servers
 * with active access, Request access otherwise), recent Quick Connects and
 * a "Quick Connect..." shortcut.
 */
function NewConnectionDialog({ open, onClose }) {
  const { openTab, openRdpTab, openTabForAccessRequest, refreshLiveSessions } = useTerminalWorkspace();
  const { allowed: quickConnectAllowed, openQuickConnect } = useQuickConnect();

  const [query, setQuery] = useState('');
  const [servers, setServers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [recent, setRecent] = useState([]);
  const [connectingId, setConnectingId] = useState('');
  const [requestTarget, setRequestTarget] = useState(null);
  const [error, setError] = useState('');
  // serverId -> { hasActiveAccess, activeRequestId, hasPendingRequest, pendingRequestId, expiresAt }
  const [intents, setIntents] = useState({});

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setError('');
    refreshLiveSessions();
    getHistory({ limit: 5 })
      .then(setRecent)
      .catch(() => setRecent([]));
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    setLoading(true);
    const t = setTimeout(() => {
      listServers({ page: 1, pageSize: 20, search: query || undefined })
        .then((data) => {
          const items = data.items || [];
          setServers(items);
          // Bulk intent lookup — one request for the whole visible list
          // instead of an N+1 fan-out (server list is capped at 20/page,
          // well under the endpoint's 50-id limit).
          return getAccessIntents(items.map((s) => s.id));
        })
        .then((map) => setIntents(map || {}))
        .catch(() => setServers([]))
        .finally(() => setLoading(false));
    }, 200);
    return () => clearTimeout(t);
  }, [open, query]);

  const handleServerConnect = async (server) => {
    setError('');
    setConnectingId(server.id);
    try {
      // Re-check the single-server intent right before connecting (the bulk
      // list above is a snapshot used only to pick the right button label —
      // it can go stale between opening the dialog and clicking Connect).
      const intent = await getAccessIntent(server.id);
      if (intent?.hasActiveAccess && intent.activeRequestId) {
        const meta = {
          label: server.displayName || server.hostname,
          env: server.environment,
          host: server.ipAddress || server.hostname,
        };
        if (intent.protocol === 'RDP') {
          // Windows permits one interactive session per account, so this
          // focuses an existing pane for the same server rather than opening
          // a second one that would evict it (see lib/rdpPanes.js).
          const { conflict } = openRdpTab(
            {
              requestId: intent.activeRequestId,
              serverId: server.id,
              username: intent.preferredPrincipal || undefined,
            },
            meta
          );
          if (conflict) setError('This remote desktop is already open in a tab — switched to it.');
        } else {
          // No principal picker here — omit it so the backend defaults to the
          // access request's preferred principal (matches ConnectModal).
          openTab({ requestId: intent.activeRequestId }, meta);
        }
        onClose();
      } else {
        setRequestTarget(server.id);
      }
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || 'Failed to check access');
    } finally {
      setConnectingId('');
    }
  };

  const handleOpenPending = async (server, pendingRequestId) => {
    setError('');
    setConnectingId(server.id);
    try {
      const ar = await getAccessRequest(pendingRequestId);
      openTabForAccessRequest(ar, {
        label: server.displayName || server.hostname,
        env: server.environment,
        focus: true,
      });
      onClose();
    } catch (err) {
      setError(err.response?.data?.error?.message || err.message || 'Failed to open the pending request');
    } finally {
      setConnectingId('');
    }
  };

  const handleReconnectHistory = async (item) => {
    setError('');
    if (item.authType !== 'credential') {
      onClose();
      openQuickConnect({
        host: item.host,
        port: item.port,
        username: item.username,
        authTab: item.authType === 'key' ? 'key' : 'password',
      });
      return;
    }
    setConnectingId(item.id);
    try {
      const resp = await reconnectHistory(item.id);
      openTab({ ticket: resp.ticket }, { label: `${item.username || 'user'}@${item.host}`, host: item.host, username: item.username });
      onClose();
    } catch (err) {
      const code = err.response?.data?.error?.code;
      if (code === 'SECRET_REQUIRED') {
        onClose();
        openQuickConnect({ host: item.host, port: item.port, username: item.username, authTab: 'credential' });
      } else {
        setError(err.response?.data?.error?.message || err.message || 'Failed to reconnect');
      }
    } finally {
      setConnectingId('');
    }
  };

  return (
    <>
      {/* Hidden while the request form is up: a Radix Dialog traps focus and
          pointer events, which froze the RequestForm modal layered above it. */}
      <Dialog open={open && !requestTarget} onOpenChange={(v) => !v && onClose()}>
        <DialogContent size="md" className="max-h-[80vh]">
          <DialogHeader>
            <DialogTitle>New connection</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-4">
            {error && (
              <div className="rounded-md border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </div>
            )}

            {/* Sessions still running but not open in a tab: re-attach instead
                of starting a new one (or requesting access again). */}
            {!query && <RunningSessionsList onAttached={onClose} />}

            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search servers..."
                className="pl-8"
              />
            </div>

            <div>
              <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">Servers</p>
              {loading && (
                <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" /> Searching...
                </div>
              )}
              {!loading && servers.length === 0 && (
                <p className="py-2 text-xs text-muted-foreground">No servers found.</p>
              )}
              <TooltipProvider delayDuration={300}>
                <ul className="divide-y divide-border">
                  {servers.map((s) => {
                    const onboarded = isServerOnboarded(s);
                    const intent = intents[s.id];
                    const busy = connectingId === s.id;
                    let buttonLabel = 'Request access';
                    let onClick = () => setRequestTarget(s.id);
                    let ButtonIcon = null;
                    if (intent?.hasActiveAccess) {
                      buttonLabel = 'Connect';
                      onClick = () => handleServerConnect(s);
                    } else if (intent?.hasPendingRequest) {
                      buttonLabel = 'Pending';
                      ButtonIcon = Clock;
                      onClick = () => handleOpenPending(s, intent.pendingRequestId);
                    }
                    const RowIcon = intent?.protocol === 'RDP' || s.protocol === 'rdp' ? Monitor : Terminal;
                    const row = (
                      <li key={s.id} className="flex items-center gap-2 py-2">
                        <RowIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-sm text-foreground">{s.displayName || s.hostname}</span>
                            {s.environment && <EnvironmentBadge environment={s.environment} />}
                          </div>
                          <p className="truncate text-[11px] text-muted-foreground">{s.ipAddress || s.hostname}</p>
                        </div>
                        <button
                          type="button"
                          disabled={busy || !onboarded}
                          onClick={onClick}
                          className={cn(
                            'inline-flex h-7 shrink-0 items-center gap-1 rounded-md border px-2.5 text-xs font-medium disabled:opacity-60',
                            buttonLabel === 'Connect'
                              ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/20'
                              : 'border-border text-foreground hover:bg-accent'
                          )}
                        >
                          {busy ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <>
                              {ButtonIcon && <ButtonIcon className="h-3 w-3" />}
                              {buttonLabel}
                            </>
                          )}
                        </button>
                      </li>
                    );
                    if (onboarded) return row;
                    return (
                      <Tooltip key={s.id}>
                        <TooltipTrigger asChild>{row}</TooltipTrigger>
                        <TooltipContent side="left">This server hasn&apos;t finished onboarding yet.</TooltipContent>
                      </Tooltip>
                    );
                  })}
                </ul>
              </TooltipProvider>
            </div>

            {recent.length > 0 && (
              <div>
                <p className="mb-1.5 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  Recent Quick Connects
                </p>
                <ul className="divide-y divide-border">
                  {recent.map((item) => (
                    <li key={item.id} className="flex items-center gap-2 py-2">
                      <Zap className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                        {item.username}@{item.host}:{item.port}
                      </span>
                      <button
                        type="button"
                        disabled={connectingId === item.id}
                        onClick={() => handleReconnectHistory(item)}
                        className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-border px-2.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-60"
                      >
                        {connectingId === item.id ? <Loader2 className="h-3 w-3 animate-spin" /> : 'Connect again'}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {quickConnectAllowed && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  openQuickConnect();
                }}
                className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline"
              >
                <Zap className="h-3.5 w-3.5" />
                Quick Connect...
              </button>
            )}

            <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <FolderOpen className="h-3 w-3 shrink-0" aria-hidden="true" />
              Need to copy files? Once connected, open Files in the tab bar to upload and download.
            </p>
          </DialogBody>
        </DialogContent>
      </Dialog>

      {requestTarget && (
        <RequestForm
          open={!!requestTarget}
          onClose={() => setRequestTarget(null)}
          onSuccess={(created) => {
            setRequestTarget(null);
            onClose();
            // Auto-approved (non-prod / policy allow) → straight to a
            // terminal tab; otherwise a "request" status tab that polls
            // until a manager decides.
            if (created) openTabForAccessRequest(created, { focus: true });
          }}
          initialServerId={requestTarget}
        />
      )}
    </>
  );
}

export default NewConnectionDialog;
