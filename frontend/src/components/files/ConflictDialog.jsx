import { useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogBody, DialogFooter, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';

const LABELS = {
  merge: 'Merge',
  keepBoth: 'Keep both',
  cancel: 'Cancel upload',
  replace: 'Replace',
  skip: 'Skip',
};

/**
 * Asks about one name conflict at a time (lib/files/conflicts.js):
 *   folder  "photos" already exists here → Merge / Keep both / Cancel
 *   file    "a.txt" already exists       → Replace / Skip / Keep both
 * With more conflicts waiting, "Apply to all" answers the rest the same way.
 *   prompt { kind, name, dir, choices, remaining }
 */
function ConflictDialog({ prompt, onAnswer }) {
  const [applyAll, setApplyAll] = useState(false);
  useEffect(() => setApplyAll(false), [prompt]);
  if (!prompt) return null;
  const folder = prompt.kind === 'folder';
  const primary = folder ? (prompt.choices.includes('merge') ? 'merge' : 'keepBoth') : 'replace';
  const answer = (d) => onAnswer(d, applyAll);

  return (
    <Dialog open onOpenChange={(v) => !v && answer(folder ? 'cancel' : 'skip')}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{folder ? 'Folder already exists' : 'File already exists'}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-3">
          <DialogDescription>
            <span className="font-medium text-foreground">{prompt.name}</span> already exists in{' '}
            <span className="font-mono text-xs">{prompt.dir}</span>.
            {folder
              ? prompt.choices.includes('merge')
                ? ' Merge adds the uploaded files into it (you will be asked about files that already exist). Keep both uploads into a new folder.'
                : ' A file has that name, so the folder will be uploaded under a new name.'
              : ' Replace overwrites it. Keep both uploads this one with a new name.'}
          </DialogDescription>
          {prompt.remaining > 0 && (
            <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
              <Checkbox checked={applyAll} onChange={(e) => setApplyAll(e.target.checked)} />
              Apply to all {prompt.remaining + 1} conflicts
            </label>
          )}
        </DialogBody>
        <DialogFooter>
          {prompt.choices
            .filter((c) => c !== primary)
            .map((c) => (
              <Button key={c} type="button" variant="outline" size="sm" onClick={() => answer(c)}>
                {LABELS[c]}
              </Button>
            ))}
          <Button type="button" size="sm" autoFocus onClick={() => answer(primary)}>
            {LABELS[primary]}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default ConflictDialog;
