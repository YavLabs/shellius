import { cn } from '@/lib/utils';

/**
 * Centred empty / error state for the Files page content area: icon in a
 * muted circle, title, explanation and optional actions (same anatomy as
 * components/ui/EmptyState, without the dashed card so it can fill a pane).
 */
function StateMessage({ icon: Icon, title, children, actions, spin = false, tone = 'muted', className }) {
  return (
    <div className={cn('flex h-full min-h-[16rem] flex-col items-center justify-center px-6 py-12 text-center', className)} role={tone === 'error' ? 'alert' : undefined}>
      {Icon && (
        <div className={cn('mb-4 flex h-12 w-12 items-center justify-center rounded-full', tone === 'error' ? 'bg-destructive/10' : 'bg-muted')}>
          <Icon className={cn('h-6 w-6', tone === 'error' ? 'text-destructive' : 'text-muted-foreground', spin && 'animate-spin')} aria-hidden="true" />
        </div>
      )}
      <p className="text-sm font-semibold text-foreground">{title}</p>
      {children && <div className="mt-1 max-w-sm text-sm text-muted-foreground">{children}</div>}
      {actions && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{actions}</div>}
    </div>
  );
}

export default StateMessage;
