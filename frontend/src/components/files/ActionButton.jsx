import { forwardRef } from 'react';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

/**
 * Compact text button for the Files toolbars (h-8, like the Terminals tab
 * bar buttons). Disabled buttons explain why in a tooltip: a disabled
 * <button> gets no pointer events, so the tooltip hangs off a focusable
 * wrapper (same trick as workspace/files/FilesToolbar ToolButton).
 */
const ActionButton = forwardRef(function ActionButton(
  { icon: Icon, label, onClick, disabled = false, reason, variant = 'outline', iconOnly = false, className, ...props },
  ref
) {
  const button = (
    <button
      ref={ref}
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={iconOnly ? label : undefined}
      className={cn(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-40',
        iconOnly ? 'w-8 justify-center' : 'px-2.5',
        variant === 'primary' && 'bg-primary text-primary-foreground hover:bg-primary/90',
        variant === 'outline' && 'border border-border bg-background text-foreground hover:bg-accent',
        variant === 'ghost' && 'text-muted-foreground hover:bg-accent hover:text-foreground',
        variant === 'danger' && 'border border-border bg-background text-destructive hover:bg-destructive/10',
        className
      )}
      {...props}
    >
      {Icon && <Icon className="h-3.5 w-3.5" aria-hidden="true" />}
      {!iconOnly && <span>{label}</span>}
    </button>
  );
  if (!disabled && !iconOnly) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={cn('inline-flex', disabled && 'cursor-not-allowed')} tabIndex={disabled ? 0 : -1}>
          {button}
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="max-w-xs">
        {disabled && reason ? reason : label}
      </TooltipContent>
    </Tooltip>
  );
});

export default ActionButton;
