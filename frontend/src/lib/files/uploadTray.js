/**
 * Upload tray model: group the flat upload queue (hooks/useFileUploads) into
 * what the tray shows — one row per loose file, one row per uploaded folder
 * with aggregate progress — plus the headline. Pure, unit tested.
 */

export const RUNNING = new Set(['starting', 'uploading', 'completing']);
const WAITING = new Set(['queued']);
const NEEDS_USER = new Set(['error', 'conflict']);

export function itemBytesDone(item) {
  if (item.state === 'done') return item.size || 0;
  return item.progress?.bytesDone ?? 0;
}

/** Aggregate over several upload items (a folder, or the whole tray). */
export function aggregate(items) {
  const counts = { queued: 0, running: 0, paused: 0, done: 0, error: 0, conflict: 0, cancelled: 0 };
  let totalBytes = 0;
  let bytesDone = 0;
  let speed = 0;
  for (const it of items) {
    if (RUNNING.has(it.state)) counts.running += 1;
    else if (WAITING.has(it.state)) counts.queued += 1;
    else if (counts[it.state] != null) counts[it.state] += 1;
    if (it.state === 'cancelled') continue;
    totalBytes += it.size || 0;
    bytesDone += itemBytesDone(it);
    if (it.state === 'uploading') speed += it.progress?.speed || 0;
  }
  const remaining = Math.max(0, totalBytes - bytesDone);
  const pct = totalBytes > 0 ? Math.min(100, Math.round((bytesDone / totalBytes) * 100)) : counts.done > 0 ? 100 : 0;
  let state;
  if (counts.running + counts.queued > 0) state = 'uploading';
  else if (counts.paused > 0) state = 'paused';
  else if (counts.error + counts.conflict > 0) state = counts.conflict > 0 && counts.error === 0 ? 'conflict' : 'error';
  else if (counts.done > 0) state = 'done';
  else state = 'cancelled';
  return {
    counts,
    total: items.length,
    totalBytes,
    bytesDone,
    pct,
    speed,
    eta: speed > 0 ? remaining / speed : null,
    state,
  };
}

/**
 * Flat items → tray rows, in the order they were added.
 * Items with `groupId` (one folder upload) collapse into one row.
 * → [{ kind: 'file', id, item } | { kind: 'folder', id, name, dir, sessionId, items, agg }]
 */
export function trayRows(items) {
  const rows = [];
  const groups = new Map();
  for (const it of items) {
    if (!it.groupId) {
      rows.push({ kind: 'file', id: it.id, item: it });
      continue;
    }
    let g = groups.get(it.groupId);
    if (!g) {
      g = { kind: 'folder', id: it.groupId, name: it.groupName || 'Folder', dir: it.groupDir || it.dir, sessionId: it.sessionId, items: [] };
      groups.set(it.groupId, g);
      rows.push(g);
    }
    g.items.push(it);
  }
  for (const g of groups.values()) g.agg = aggregate(g.items);
  return rows;
}

/** "Uploading 2 of 5" / "Paused" / "4 uploads complete" / "1 upload failed". */
export function trayHeadline(rows) {
  const units = rows.map((r) => (r.kind === 'folder' ? r.agg.state : rowState(r.item.state)));
  const total = units.filter((s) => s !== 'cancelled').length;
  const active = units.filter((s) => s === 'uploading').length;
  const failed = units.filter((s) => s === 'error').length;
  const conflicts = units.filter((s) => s === 'conflict').length;
  const done = units.filter((s) => s === 'done').length;
  if (active > 0) return `Uploading ${done + 1 > total ? total : done + 1} of ${total}`;
  if (conflicts > 0) return `${conflicts} upload${conflicts === 1 ? ' needs' : 's need'} a decision`;
  if (failed > 0) return `${failed} upload${failed === 1 ? '' : 's'} failed`;
  if (units.some((s) => s === 'paused')) return 'Uploads paused';
  if (done > 0) return `${done} upload${done === 1 ? '' : 's'} complete`;
  return 'Uploads cancelled';
}

function rowState(state) {
  if (RUNNING.has(state) || WAITING.has(state)) return 'uploading';
  return state;
}

/** Any upload still moving bytes or waiting to (drives the beforeunload warning). */
export const hasRunningUploads = (items) => items.some((it) => RUNNING.has(it.state) || WAITING.has(it.state) || it.state === 'paused');

/** Short text for the aria-live region when an upload finishes or fails. */
export function announcement(prev, next) {
  const before = new Map(prev.map((it) => [it.id, it.state]));
  const msgs = [];
  for (const it of next) {
    const was = before.get(it.id);
    if (was === it.state) continue;
    if (it.state === 'done' && !it.groupId) msgs.push(`${it.name} uploaded.`);
    if (it.state === 'error') msgs.push(`${it.name} failed to upload.`);
    if (it.state === 'conflict') msgs.push(`${it.name} already exists.`);
  }
  return msgs.join(' ');
}
