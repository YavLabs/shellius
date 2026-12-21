import { parentPath } from '@/lib/fileTransfer';

/**
 * Drag-and-drop rules for the Files page, framework-free so they are unit
 * tested (2.2.0-files-page.md "Drag and drop"). Native HTML5 DnD: the only
 * kind of drag that can carry files in from the desktop, and the only one
 * Chromium lets out to the desktop (DownloadURL).
 *
 * Telling drags apart: during dragenter/dragover the browser only exposes
 * `dataTransfer.types`, never the data. Internal drags set INTERNAL_MIME;
 * desktop drags list "Files"; anything else (a text selection, a link) is
 * ignored so we never hijack ordinary text dragging.
 */

export const INTERNAL_MIME = 'application/x-shellius-files+json';

/** 'internal' | 'external' | null */
export function dragSource(types) {
  const list = Array.from(types || []);
  if (list.includes(INTERNAL_MIME)) return 'internal';
  if (list.includes('Files')) return 'external';
  return null;
}

/** Hover a folder this long while dragging and it opens (spring-loaded). */
export const SPRING_LOAD_MS = 800;
/** Distance from the scroller's top/bottom edge that starts auto-scrolling. */
export const AUTO_SCROLL_EDGE_PX = 56;
export const AUTO_SCROLL_MAX_PX = 18;

const isSameOrInside = (path, dir) => dir === path || dir.startsWith(path.endsWith('/') ? path : `${path}/`);

/**
 * Can these dragged paths be moved into `targetDir`?
 * → { enabled, reason }. Moving into the folder they are already in is a
 * no-op (refused quietly with a reason); moving a folder into itself or one
 * of its children is refused like the API's INVALID_MOVE.
 */
export function moveTargetState(paths, targetDir) {
  if (!targetDir || !paths?.length) return { enabled: false, reason: 'Nothing to move.' };
  if (paths.some((p) => isSameOrInside(p, targetDir))) {
    return { enabled: false, reason: 'A folder cannot be moved into itself.' };
  }
  if (paths.every((p) => parentPath(p) === targetDir)) {
    return { enabled: false, reason: 'Already in this folder.' };
  }
  return { enabled: true, reason: null };
}

/**
 * dragenter/dragleave fire for every child element the pointer crosses, so a
 * boolean "over" flag flickers. Count instead: enter +1, leave -1, and the
 * zone is active while the count is above zero. drop / dragend reset.
 */
export function nextDragDepth(depth, eventType) {
  if (eventType === 'dragenter') return depth + 1;
  if (eventType === 'dragleave') return Math.max(0, depth - 1);
  if (eventType === 'drop' || eventType === 'dragend' || eventType === 'reset') return 0;
  return depth;
}

/**
 * Pixels to scroll this frame for a pointer at `y` inside a scroller whose
 * visible box is `rect` ({ top, bottom }): proportional to how deep into the
 * edge band the pointer is, negative = up. 0 outside the bands.
 */
export function autoScrollDelta(y, rect, { edge = AUTO_SCROLL_EDGE_PX, max = AUTO_SCROLL_MAX_PX } = {}) {
  if (!rect || !Number.isFinite(y)) return 0;
  const height = rect.bottom - rect.top;
  const band = Math.min(edge, height / 3);
  if (band <= 0) return 0;
  if (y < rect.top + band) {
    const depth = Math.min(1, (rect.top + band - y) / band);
    return -Math.ceil(depth * max);
  }
  if (y > rect.bottom - band) {
    const depth = Math.min(1, (y - (rect.bottom - band)) / band);
    return Math.ceil(depth * max);
  }
  return 0;
}

/**
 * Spring-loading as a pure step function. Call on every dragover with the
 * folder under the pointer (or null); `fire` is the folder to open now.
 *   state { target, since, fired }
 */
export function springStep(state, target, now, delay = SPRING_LOAD_MS) {
  if (!target) return { state: { target: null, since: 0, fired: false }, fire: null };
  if (!state || state.target !== target) return { state: { target, since: now, fired: false }, fire: null };
  if (!state.fired && now - state.since >= delay) return { state: { ...state, fired: true }, fire: target };
  return { state, fire: null };
}

/** What an internal drag carries (also set as JSON under INTERNAL_MIME). */
export function dragPayload({ sessionId, paths, sourceDir }) {
  return { v: 1, sessionId, paths: [...paths], sourceDir };
}

export function parseDragPayload(text) {
  try {
    const p = JSON.parse(text);
    if (p && p.v === 1 && typeof p.sessionId === 'string' && Array.isArray(p.paths)) return p;
  } catch {
    /* not ours */
  }
  return null;
}

/** "Move 3 items" / "Move notes.txt" — the drag preview and live region text. */
export function dragLabel(names) {
  if (!names?.length) return '';
  return names.length === 1 ? names[0] : `${names.length} items`;
}

/**
 * Chromium's drag-out-to-desktop: `DownloadURL` = "mime:filename:absoluteUrl".
 * Colons in the file name would break the format, so they are replaced.
 */
export function downloadUrlValue(filename, absoluteUrl, mime = 'application/octet-stream') {
  return `${mime}:${String(filename).replace(/:/g, '_')}:${absoluteUrl}`;
}

/** Feature check: only Chromium-based browsers honour DownloadURL. */
export function supportsDownloadUrl(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return false;
  const brands = nav.userAgentData?.brands;
  if (Array.isArray(brands)) return brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand));
  return /Chrome\/|Chromium\/|Edg\//.test(nav.userAgent || '') && !/Firefox\//.test(nav.userAgent || '');
}

/** Coarse pointer (touch) devices: no drag-and-drop, menus instead. */
export function isTouchOnly(win = typeof window !== 'undefined' ? window : null) {
  try {
    return !!win?.matchMedia?.('(hover: none) and (pointer: coarse)').matches;
  } catch {
    return false;
  }
}
