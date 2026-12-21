import { planUpload } from '@/lib/files/folderTree';
import {
  applyFileDecision,
  createConflictQueue,
  folderChoices,
  folderPlanOptions,
  rootConflicts,
  splitFileConflicts,
} from '@/lib/files/conflicts';

/**
 * Everything between "the user dropped / picked something" and "queue it":
 * folder conflicts, the plan, top-level file conflicts and the size limit.
 * `ask(prompt)` resolves to { decision, applyAll } (the ConflictDialog);
 * injected so the whole flow is unit tested without React.
 *
 * → {
 *     mkdirs,                                  absolute folders to create (parents first)
 *     groups: [{ name, uploads }],             one per uploaded top-level folder
 *     loose: [upload],                         top-level files
 *     tooBig: [upload],                        over maxBytes, not queued
 *     skipped: number,                         files the user chose to skip
 *   }
 */
export async function prepareUpload({ destDir, tree, existing = [], ask, maxBytes = null }) {
  // 1. Top-level folders that already exist: Merge / Keep both / Cancel.
  const dirRoots = tree.roots.filter((r) => r.type === 'dir');
  const folderConflicts = rootConflicts(dirRoots, existing);
  const answers = {};
  let folderPolicy = null;
  for (let i = 0; i < folderConflicts.length; i += 1) {
    const c = folderConflicts[i];
    const choices = folderChoices(c);
    let decision = folderPolicy && choices.includes(folderPolicy) ? folderPolicy : null;
    if (!decision && folderPolicy === 'merge') decision = 'keepBoth'; // can't merge into a file
    if (!decision) {
      // eslint-disable-next-line no-await-in-loop
      const res = await ask({ kind: 'folder', name: c.name, dir: destDir, choices, remaining: folderConflicts.length - i - 1 });
      decision = res.decision;
      if (res.applyAll) folderPolicy = decision;
    }
    answers[c.name] = decision;
  }
  const existingNames = existing.map((e) => e.name);
  const plan = planUpload(destDir, tree, folderPlanOptions(answers, existingNames));

  // 2. Top-level files that already exist: Replace / Skip / Keep both (+ apply to all).
  const looseAll = plan.uploads.filter((u) => !u.relPath.includes('/'));
  const inFolders = plan.uploads.filter((u) => u.relPath.includes('/'));
  const { clear, conflicting } = splitFileConflicts(looseAll, existingNames);
  const taken = new Set([...existingNames, ...clear.map((u) => u.name)]);
  const queue = createConflictQueue(conflicting);
  for (let next = queue.next(); next; ) {
    // eslint-disable-next-line no-await-in-loop
    const res = await ask({ kind: 'file', name: next.name, dir: destDir, choices: ['replace', 'skip', 'keepBoth'], remaining: queue.remaining - 1 });
    next = queue.answer(res.decision, res.applyAll);
  }
  let skipped = 0;
  const loose = [...clear];
  for (const { upload, decision } of queue.results) {
    const resolved = applyFileDecision(upload, decision, taken);
    if (resolved) loose.push(resolved);
    else skipped += 1;
  }

  // 3. Size limit: refuse up front instead of after a 413.
  const tooBig = [];
  const fits = (u) => {
    if (maxBytes && u.file.size > maxBytes) {
      tooBig.push(u);
      return false;
    }
    return true;
  };
  const looseOk = loose.filter(fits);
  const byRoot = new Map();
  for (const u of inFolders.filter(fits)) {
    if (!byRoot.has(u.root)) byRoot.set(u.root, []);
    byRoot.get(u.root).push(u);
  }
  // Empty dropped folders still need their mkdir, but no tray group.
  const groups = [...byRoot].map(([name, uploads]) => ({ name, uploads }));
  return { mkdirs: plan.mkdirs, groups, loose: looseOk, tooBig, skipped };
}
