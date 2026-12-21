import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody, DialogFooter } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { validEntryName } from '@/lib/fileTransfer';

/**
 * Asks for one file or folder name (New folder, Rename). `onSubmit(name)` may
 * throw; its message is shown in the dialog and the dialog stays open.
 */
function NameDialog({ open, title, label = 'Name', initialValue = '', submitLabel = 'Save', onSubmit, onClose, errorMessage }) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setValue(initialValue);
      setError('');
      setBusy(false);
    }
  }, [open, initialValue]);

  const submit = async (e) => {
    e.preventDefault();
    const invalid = validEntryName(value);
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError('');
    try {
      await onSubmit(value.trim());
    } catch (err) {
      setError(errorMessage ? errorMessage(err) : err?.message || 'Failed.');
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => !v && onClose()}>
      <DialogContent size="sm">
        <form onSubmit={submit} className="flex min-h-0 flex-col">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <DialogBody className="space-y-2">
            <label className="block text-xs font-medium text-muted-foreground" htmlFor="file-name-input">
              {label}
            </label>
            <input
              id="file-name-input"
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              spellCheck={false}
              autoComplete="off"
              className="h-9 w-full rounded-md border border-input bg-background px-3 font-mono text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
            />
            {error && <p className="text-xs text-destructive">{error}</p>}
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? 'Saving…' : submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export default NameDialog;
