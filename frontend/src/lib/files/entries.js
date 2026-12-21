/**
 * Listing helpers for the Files page: sort, filter and the "kind" of an
 * entry (drives the icon and the Type column). Pure, unit tested.
 */

export const SORT_KEYS = [
  { value: 'name', label: 'Name' },
  { value: 'size', label: 'Size' },
  { value: 'mtime', label: 'Modified' },
  { value: 'type', label: 'Type' },
];

export const DEFAULT_SORT = { key: 'name', dir: 'asc' };

const KIND_BY_EXT = {
  archive: ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'jar', 'war', 'deb', 'rpm'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'ico', 'tif', 'tiff', 'heic'],
  video: ['mp4', 'mkv', 'mov', 'avi', 'webm'],
  audio: ['mp3', 'wav', 'flac', 'ogg', 'm4a'],
  code: [
    'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'php',
    'sh', 'bash', 'zsh', 'ps1', 'sql', 'html', 'css', 'scss', 'vue', 'swift', 'lua', 'pl',
  ],
  config: ['json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'xml', 'properties', 'service', 'plist'],
  text: ['txt', 'md', 'log', 'csv', 'tsv', 'rst', 'out'],
  pdf: ['pdf'],
  sheet: ['xls', 'xlsx', 'ods'],
  doc: ['doc', 'docx', 'odt', 'rtf'],
  key: ['pem', 'key', 'crt', 'cer', 'pub', 'p12', 'pfx', 'gpg', 'asc'],
  database: ['db', 'sqlite', 'sqlite3', 'dump', 'bak'],
};

const EXT_TO_KIND = Object.fromEntries(
  Object.entries(KIND_BY_EXT).flatMap(([kind, exts]) => exts.map((e) => [e, kind]))
);

const KIND_LABELS = {
  folder: 'Folder',
  symlink: 'Link',
  other: 'Special file',
  archive: 'Archive',
  image: 'Image',
  video: 'Video',
  audio: 'Audio',
  code: 'Source code',
  config: 'Config',
  text: 'Text',
  pdf: 'PDF',
  sheet: 'Spreadsheet',
  doc: 'Document',
  key: 'Key / certificate',
  database: 'Database',
  file: 'File',
};

/** "release.tar.gz" → "gz"; ".env" → "env"; "Makefile" → "". */
export function extensionOf(name) {
  const n = String(name || '');
  const i = n.lastIndexOf('.');
  if (i === -1 || i === n.length - 1) return '';
  return n.slice(i + 1).toLowerCase();
}

export function entryKind(entry) {
  if (!entry) return 'file';
  if (entry.type === 'dir') return 'folder';
  if (entry.type === 'symlink') return 'symlink';
  if (entry.type === 'other') return 'other';
  const name = String(entry.name || '');
  if (/^\.env(\..*)?$/i.test(name)) return 'config';
  return EXT_TO_KIND[extensionOf(name)] || 'file';
}

export const kindLabel = (kind) => KIND_LABELS[kind] || 'File';

const isDir = (e) => e.type === 'dir';
const byName = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base', numeric: true });

/** Folders always first (either direction), then by key, ties by name. */
export function sortEntries(entries, { key = 'name', dir = 'asc' } = DEFAULT_SORT) {
  const sign = dir === 'desc' ? -1 : 1;
  const cmp = (a, b) => {
    let r = 0;
    if (key === 'size') r = (Number(a.size) || 0) - (Number(b.size) || 0);
    else if (key === 'mtime') r = (Date.parse(a.mtime) || 0) - (Date.parse(b.mtime) || 0);
    else if (key === 'type') r = kindLabel(entryKind(a)).localeCompare(kindLabel(entryKind(b)));
    if (r === 0) r = byName(a, b);
    return r * sign;
  };
  return [...(entries || [])].sort((a, b) => {
    const d = (isDir(a) ? 0 : 1) - (isDir(b) ? 0 : 1);
    return d !== 0 ? d : cmp(a, b);
  });
}

/** Case-insensitive substring filter on the name. */
export function filterEntries(entries, query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return entries || [];
  return (entries || []).filter((e) => String(e.name).toLowerCase().includes(q));
}

/** Sort + filter in one go: what the list / grid show. */
export function visibleEntries(entries, { query = '', sort = DEFAULT_SORT } = {}) {
  return sortEntries(filterEntries(entries, query), sort);
}

/** "0644" → "rw-r--r--" (directories get a leading d). */
export function permissionString(mode, type) {
  const m = parseInt(String(mode || ''), 8);
  if (!Number.isFinite(m)) return '';
  const bits = ['r', 'w', 'x'];
  let out = type === 'dir' ? 'd' : type === 'symlink' ? 'l' : '-';
  for (let i = 8; i >= 0; i -= 1) out += m & (1 << i) ? bits[(8 - i) % 3] : '-';
  return out;
}
