/**
 * Name conflicts on upload (2.2.0-files-page.md "Folder upload"):
 *   folder exists → Merge / Keep both ("name (1)") / Cancel
 *   file exists   → Replace / Skip / Keep both, with "apply to all"
 * Pure helpers; the dialogs only ask and pass the answer back here.
 */

const TAR_EXT = /\.tar\.[a-z0-9]+$/i;

/** "a.txt" → ["a", ".txt"]; "x.tar.gz" → ["x", ".tar.gz"]; ".env" → [".env", ""]. */
export function splitName(name, { isDir = false } = {}) {
  const n = String(name || '');
  if (isDir) return [n, ''];
  const tar = n.match(TAR_EXT);
  if (tar && tar.index > 0) return [n.slice(0, tar.index), tar[0]];
  const i = n.lastIndexOf('.');
  if (i <= 0) return [n, ''];
  return [n.slice(0, i), n.slice(i)];
}

/**
 * First free "name (n).ext" not in `taken` (Set or array of names). The
 * returned name is NOT added to `taken`; callers add it when they use it.
 */
export function uniqueName(name, taken, { isDir = false } = {}) {
  const set = taken instanceof Set ? taken : new Set(taken || []);
  if (!set.has(name)) return name;
  const [stem, ext] = splitName(name, { isDir });
  // "report (2).pdf" → keep counting from 3, not "report (2) (1).pdf".
  const m = stem.match(/^(.*) \((\d+)\)$/);
  const base = m ? m[1] : stem;
  let i = m ? Number(m[2]) + 1 : 1;
  for (;;) {
    const candidate = `${base} (${i})${ext}`;
    if (!set.has(candidate)) return candidate;
    i += 1;
  }
}

/**
 * Dropped/picked roots that collide with something already in the folder.
 * → [{ name, type: 'dir'|'file', existingType }]
 */
export function rootConflicts(roots, existingEntries) {
  const existing = new Map((existingEntries || []).map((e) => [e.name, e.type]));
  return (roots || [])
    .filter((r) => existing.has(r.name))
    .map((r) => ({ ...r, existingType: existing.get(r.name) }));
}

/** Folder answers allowed for a root conflict (a folder can't merge into a file). */
export function folderChoices(conflict) {
  return conflict.existingType === 'dir' ? ['merge', 'keepBoth', 'cancel'] : ['keepBoth', 'cancel'];
}

/**
 * Apply the folder answers → planUpload options.
 *   answers { [rootName]: 'merge' | 'keepBoth' | 'cancel' }
 * Merged folders upload into the existing one; their files then go through
 * the file-conflict step on 409. Kept-both roots get a fresh "name (n)".
 */
export function folderPlanOptions(answers, existingNames) {
  const taken = new Set(existingNames || []);
  const renames = {};
  const skipRoots = [];
  for (const [name, answer] of Object.entries(answers || {})) {
    if (answer === 'cancel') skipRoots.push(name);
    else if (answer === 'keepBoth') {
      const next = uniqueName(name, taken, { isDir: true });
      taken.add(next);
      renames[name] = next;
    }
  }
  return { renames, skipRoots };
}

export const FILE_CHOICES = ['replace', 'skip', 'keepBoth'];

/**
 * Resolve one file conflict.
 *   upload    { name, path, dir, ... }
 *   decision  'replace' | 'skip' | 'keepBoth'
 *   taken     names already present in upload.dir (mutated for keepBoth)
 * → the upload to queue (overwrite flag / new name), or null for skip.
 */
export function applyFileDecision(upload, decision, taken) {
  if (decision === 'skip') return null;
  if (decision === 'replace') return { ...upload, overwrite: true };
  const set = taken instanceof Set ? taken : new Set(taken || []);
  const name = uniqueName(upload.name, set);
  set.add(name);
  const dir = upload.dir || '';
  const path = dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
  return { ...upload, name, path, overwrite: false };
}

/**
 * Split top-level uploads into the ones that are clear and the ones whose
 * name already exists in the current folder (checked up front, so the user
 * is asked once before anything is sent). Deeper files of a merged folder
 * are detected later, by the server's 409 ALREADY_EXISTS.
 */
export function splitFileConflicts(uploads, existingNames) {
  const taken = new Set(existingNames || []);
  const clear = [];
  const conflicting = [];
  for (const u of uploads) (taken.has(u.name) ? conflicting : clear).push(u);
  return { clear, conflicting };
}

/**
 * A conflict queue with "apply to all": `next()` gives the next conflict to
 * ask about (or null), `answer(decision, applyToAll)` records it. Once
 * applyToAll is set, the remaining conflicts are resolved without asking.
 * → { next, answer, results: [{ upload, decision }] }
 */
export function createConflictQueue(conflicts) {
  const pending = [...(conflicts || [])];
  const results = [];
  let policy = null;
  const drain = () => {
    while (policy && pending.length) results.push({ upload: pending.shift(), decision: policy });
  };
  return {
    next() {
      drain();
      return pending[0] || null;
    },
    answer(decision, applyToAll = false) {
      const upload = pending.shift();
      if (upload) results.push({ upload, decision });
      if (applyToAll) policy = decision;
      drain();
      return pending[0] || null;
    },
    get remaining() {
      return pending.length;
    },
    get policy() {
      return policy;
    },
    results,
  };
}
