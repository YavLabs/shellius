import { Clock, History, KeyRound, Loader2, Plug, Search, Server, X, Zap } from 'lucide-react';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import EnvironmentBadge from '@/components/shared/EnvironmentBadge';
import { cn } from '@/lib/utils';

function SectionTitle({ children, count }) {
  return (
    <h2 className="flex items-center justify-between px-2 pb-1 pt-3 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
      <span>{children}</span>
      {count > 0 && <span className="tabular-nums">{count}</span>}
    </h2>
  );
}

function RowShell({ active, children, className, ...props }) {
  return (
    <li
      className={cn(
        'group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
        active ? 'bg-accent text-foreground' : 'text-foreground hover:bg-accent/50',
        className
      )}
      {...props}
    >
      {children}
    </li>
  );
}

function SmallButton({ children, onClick, disabled, variant = 'outline', label }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60',
        variant === 'primary'
          ? 'border border-primary/40 bg-primary/10 text-primary hover:bg-primary/20'
          : 'border border-border text-foreground hover:bg-accent'
      )}
    >
      {children}
    </button>
  );
}

/**
 * Left rail of the Files page (2.2.0-files-page.md): host search, then
 * Connected / Available / Pending / Other servers, Quick Connect and recent
 * locations. Presentation only; Files.jsx owns the data and actions.
 */
function FilesRail({
  query,
  onQuery,
  sections,
  ended = [],
  loading,
  error,
  activeId,
  busyId,
  onSelect,
  onClose,
  onOpen,
  onRequest,
  onPending,
  quickConnectAllowed,
  onQuickConnect,
  recent = [],
  onRecent,
  className,
}) {
  const { connected, available, pending, other } = sections;
  const nothing = !loading && connected.length + available.length + pending.length + other.length + ended.length === 0;

  return (
    <nav aria-label="Servers" className={cn('flex w-64 shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-card', className)}>
      <div className="shrink-0 border-b border-border p-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => onQuery(e.target.value)}
            placeholder="Search hosts"
            aria-label="Search hosts"
            className="h-8 w-full rounded-md border border-input bg-background pl-8 pr-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-ring"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2">
        {error && (
          <p role="alert" className="mx-1 mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive">
            {error}
          </p>
        )}

        {(connected.length > 0 || ended.length > 0) && (
          <section aria-label="Connected">
            <SectionTitle count={connected.length}>Connected</SectionTitle>
            <ul className="space-y-0.5">
              {connected.map(({ session, server, label }) => (
                <RowShell key={session.id} active={activeId === session.id}>
                  <button
                    type="button"
                    onClick={() => onSelect(session.id)}
                    aria-current={activeId === session.id ? 'true' : undefined}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {server?.environment && <EnvironmentBadge environment={server.environment} />}
                    {!server && <Zap className="h-3 w-3 shrink-0 text-amber-500" aria-label="Quick Connect" />}
                  </button>
                  <button
                    type="button"
                    aria-label={`Disconnect ${label}`}
                    title="Disconnect"
                    onClick={() => onClose(session.id)}
                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-muted-foreground opacity-0 hover:bg-background hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </RowShell>
              ))}
              {ended.map(({ id, label }) => (
                <RowShell key={id} active={activeId === id}>
                  <button
                    type="button"
                    onClick={() => onSelect(id)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded text-left text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="h-2 w-2 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    <span className="text-[10px] uppercase tracking-wide">Ended</span>
                  </button>
                </RowShell>
              ))}
            </ul>
          </section>
        )}

        {available.length > 0 && (
          <section aria-label="Available">
            <SectionTitle count={available.length}>Available</SectionTitle>
            <ul className="space-y-0.5">
              {available.map(({ server, intent, label }) => (
                <RowShell key={server.id}>
                  <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate" title={server.hostname}>
                    {label}
                  </span>
                  <SmallButton variant="primary" disabled={busyId === server.id} onClick={() => onOpen(server, intent)} label={`Open files on ${label}`}>
                    {busyId === server.id ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plug className="h-3 w-3" />}
                    Open
                  </SmallButton>
                </RowShell>
              ))}
            </ul>
          </section>
        )}

        {pending.length > 0 && (
          <section aria-label="Pending">
            <SectionTitle count={pending.length}>Pending</SectionTitle>
            <ul className="space-y-0.5">
              {pending.map(({ server, intent, label }) => (
                <RowShell key={server.id}>
                  <Clock className="h-3.5 w-3.5 shrink-0 text-amber-500" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span>
                        <SmallButton onClick={() => onPending(server, intent)} label={`Pending request for ${label}`}>
                          Pending
                        </SmallButton>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="right">Waiting for approval. Opens here as soon as it is approved.</TooltipContent>
                  </Tooltip>
                </RowShell>
              ))}
            </ul>
          </section>
        )}

        {other.length > 0 && (
          <section aria-label="Other servers">
            <SectionTitle count={other.length}>Other servers</SectionTitle>
            <ul className="space-y-0.5">
              {other.map(({ server, label }) => (
                <RowShell key={server.id}>
                  <Server className="h-3.5 w-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate text-muted-foreground" title={server.hostname}>
                    {label}
                  </span>
                  <SmallButton onClick={() => onRequest(server)} label={`Request access to ${label}`}>
                    <KeyRound className="h-3 w-3" />
                    Request
                  </SmallButton>
                </RowShell>
              ))}
            </ul>
          </section>
        )}

        {loading && (
          <p className="flex items-center gap-2 px-2 py-3 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" /> Loading servers…
          </p>
        )}
        {nothing && <p className="px-2 py-3 text-xs text-muted-foreground">{query ? 'No hosts match.' : 'No servers yet.'}</p>}

        {recent.length > 0 && !query && (
          <section aria-label="Recent locations">
            <SectionTitle>Recent</SectionTitle>
            <ul className="space-y-0.5">
              {recent.map((r) => (
                <RowShell key={`${r.serverId || r.host}|${r.path}`}>
                  <button
                    type="button"
                    onClick={() => onRecent(r)}
                    className="flex min-w-0 flex-1 items-center gap-2 rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    title={`${r.label}:${r.path}`}
                  >
                    <History className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-xs text-foreground">{r.label}</span>
                      <span className="block truncate font-mono text-[10px] text-muted-foreground">{r.path}</span>
                    </span>
                  </button>
                </RowShell>
              ))}
            </ul>
          </section>
        )}
      </div>

      {quickConnectAllowed && (
        <div className="shrink-0 border-t border-border p-2">
          <button
            type="button"
            onClick={onQuickConnect}
            className="inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-md border border-border text-xs font-medium text-foreground hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <Zap className="h-3.5 w-3.5 text-amber-500" aria-hidden="true" />
            Quick Connect
          </button>
        </div>
      )}
    </nav>
  );
}

export default FilesRail;
