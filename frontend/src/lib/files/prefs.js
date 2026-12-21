/**
 * Per-user Files page preferences in localStorage: list/grid view and recent
 * locations. Keys are scoped by user id (like the terminal workspace), so a
 * different person signing in on the same browser starts clean. Never stores
 * anything secret: server ids, labels and paths only.
 */

const VIEW_KEY = (userId) => `shellius.files.view:${userId || 'anon'}`;
const RECENT_KEY = (userId) => `shellius.files.recent:${userId || 'anon'}`;
export const RECENT_MAX = 8;

const storage = () => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
};

export function loadViewMode(userId) {
  const v = storage()?.getItem(VIEW_KEY(userId));
  return v === 'grid' ? 'grid' : 'list';
}

export function saveViewMode(userId, mode) {
  try {
    storage()?.setItem(VIEW_KEY(userId), mode === 'grid' ? 'grid' : 'list');
  } catch {
    /* quota / private mode: preference just isn't remembered */
  }
}

export function loadRecent(userId) {
  try {
    const list = JSON.parse(storage()?.getItem(RECENT_KEY(userId)) || '[]');
    return Array.isArray(list) ? list.filter((r) => r && r.path && (r.serverId || r.host)).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/**
 * Pure: put `loc` at the front, dropping an older entry for the same
 * server + path, capped at RECENT_MAX.
 */
export function pushRecent(list, loc, max = RECENT_MAX) {
  const key = (r) => `${r.serverId || r.host}|${r.path}`;
  const k = key(loc);
  return [loc, ...(list || []).filter((r) => key(r) !== k)].slice(0, max);
}

export function saveRecent(userId, list) {
  try {
    storage()?.setItem(RECENT_KEY(userId), JSON.stringify((list || []).slice(0, RECENT_MAX)));
  } catch {
    /* ignore */
  }
}

/**
 * Sign-out: forget every Files entry that names a server or a path (recent
 * locations, for any user who signed in on this browser). The list/grid
 * choice holds neither and stays.
 */
export function clearFilesData() {
  const st = storage();
  if (!st) return;
  try {
    const doomed = [];
    for (let i = 0; i < st.length; i += 1) {
      const k = st.key(i);
      if (k && k.startsWith('shellius.files.recent:')) doomed.push(k);
    }
    for (const k of doomed) st.removeItem(k);
  } catch {
    /* ignore */
  }
}
