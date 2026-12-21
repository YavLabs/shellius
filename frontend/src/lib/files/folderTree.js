import { joinPath } from '@/lib/fileTransfer';

/**
 * Folder upload: turn what the browser hands us into one tree, then into a
 * plan the page can run (2.2.0-files-page.md "Folder upload"):
 *
 *   picker (webkitdirectory) ─┐
 *                             ├─► tree { roots, dirs, files } ─► plan { mkdirs, uploads }
 *   drop (webkitGetAsEntry) ──┘
 *
 * Paths inside the tree are relative and "/"-separated ("photos/2024/a.jpg").
 * `roots` are the top-level names the user picked or dropped: each dropped
 * folder becomes one item in the upload tray; loose files stay single items.
 */

/** "a/b/c.txt" → ["a", "a/b"] */
function parentDirs(relPath) {
  const parts = relPath.split('/').filter(Boolean);
  const out = [];
  for (let i = 1; i < parts.length; i += 1) out.push(parts.slice(0, i).join('/'));
  return out;
}

function cleanRel(path) {
  return String(path || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((p) => p && p !== '.' && p !== '..')
    .join('/');
}

/** Sort parents before children (shallow first), then by name. */
const byDepth = (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b);

function finish(files, extraDirs = []) {
  const dirs = new Set(extraDirs.map(cleanRel).filter(Boolean));
  const roots = new Map(); // name → 'dir' | 'file'
  for (const f of files) {
    for (const d of parentDirs(f.relPath)) dirs.add(d);
    const top = f.relPath.split('/')[0];
    roots.set(top, f.relPath.includes('/') ? 'dir' : roots.get(top) || 'file');
  }
  for (const d of dirs) roots.set(d.split('/')[0], 'dir');
  return {
    roots: [...roots].map(([name, type]) => ({ name, type })),
    dirs: [...dirs].sort(byDepth),
    files,
  };
}

/**
 * From an <input type="file" webkitdirectory> (or plain multiple) FileList:
 * each File carries `webkitRelativePath` ("root/sub/x.txt"); plain picks have
 * it empty and become top-level files. Empty folders never reach the picker
 * (a browser limitation) — drops do include them.
 */
export function treeFromFileList(fileList) {
  const files = Array.from(fileList || []).map((file) => ({
    file,
    relPath: cleanRel(file.webkitRelativePath || file.name) || file.name,
  }));
  return finish(files);
}

/**
 * Must run synchronously inside the `drop` handler: DataTransferItems are
 * only readable during the event. Returns FileSystemEntry objects when the
 * browser supports them (all current desktop browsers), else plain Files.
 */
export function captureDrop(dataTransfer) {
  const items = Array.from(dataTransfer?.items || []).filter((it) => it.kind === 'file');
  if (items.length && typeof items[0].webkitGetAsEntry === 'function') {
    const entries = items.map((it) => it.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) return { entries, files: [] };
  }
  return { entries: [], files: Array.from(dataTransfer?.files || []) };
}

/** True when the drop holds at least one folder (decides the folder flow). */
export const dropHasFolder = (captured) => captured.entries.some((e) => e.isDirectory);

const fileOf = (entry) => new Promise((resolve, reject) => entry.file(resolve, reject));

/** readEntries returns at most ~100 entries per call: keep calling until []. */
async function readAll(dirEntry) {
  const reader = dirEntry.createReader();
  const out = [];
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch || batch.length === 0) break;
    out.push(...batch);
  }
  return out;
}

/**
 * Walk captured entries recursively → the same tree shape as
 * treeFromFileList. Unreadable entries are counted in `skipped` instead of
 * failing the whole drop.
 */
export async function treeFromCapturedDrop(captured, { limit = 50000 } = {}) {
  if (!captured.entries.length) return { ...treeFromFileList(captured.files), skipped: 0 };
  const files = [];
  const dirs = [];
  let skipped = 0;
  const walk = async (entry, prefix) => {
    if (files.length + dirs.length > limit) {
      throw Object.assign(new Error(`More than ${limit.toLocaleString()} items. Upload a smaller folder.`), {
        code: 'TOO_MANY_ITEMS',
      });
    }
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isFile) {
      try {
        files.push({ file: await fileOf(entry), relPath: rel });
      } catch {
        skipped += 1;
      }
    } else if (entry.isDirectory) {
      dirs.push(rel);
      let children = [];
      try {
        children = await readAll(entry);
      } catch {
        skipped += 1;
      }
      for (const child of children) {
        // eslint-disable-next-line no-await-in-loop
        await walk(child, rel);
      }
    }
  };
  for (const entry of captured.entries) {
    // eslint-disable-next-line no-await-in-loop
    await walk(entry, '');
  }
  return { ...finish(files, dirs), skipped };
}

/**
 * The work for one upload into `destDir`.
 *   renames   { [rootName]: newRootName } from conflict resolution ("Keep both")
 *   skipRoots root names the user cancelled
 * → { mkdirs: absolute dirs (parents first), uploads: [{ file, relPath, root, path, dir, name }] }
 */
export function planUpload(destDir, tree, { renames = {}, skipRoots = [] } = {}) {
  const skip = new Set(skipRoots);
  const mapRel = (rel) => {
    const [top, ...rest] = rel.split('/');
    return [renames[top] || top, ...rest].join('/');
  };
  const mkdirs = tree.dirs
    .filter((d) => !skip.has(d.split('/')[0]))
    .map((d) => joinPath(destDir, mapRel(d)));
  const uploads = tree.files
    .filter((f) => !skip.has(f.relPath.split('/')[0]))
    .map((f) => {
      const rel = mapRel(f.relPath);
      const path = joinPath(destDir, rel);
      const slash = rel.lastIndexOf('/');
      return {
        file: f.file,
        relPath: rel,
        root: rel.split('/')[0],
        path,
        dir: slash === -1 ? destDir : joinPath(destDir, rel.slice(0, slash)),
        name: slash === -1 ? rel : rel.slice(slash + 1),
      };
    });
  return { mkdirs, uploads };
}

/** Total bytes of a tree or plan's files. */
export const totalBytes = (files) => files.reduce((n, f) => n + (f.file?.size || 0), 0);
