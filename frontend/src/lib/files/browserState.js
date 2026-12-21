import { EMPTY_SELECTION, pruneSelection } from '@/lib/files/selection';

/**
 * Per-session browser state for the Files page. Several servers can be open
 * at once; switching between them keeps each one's folder, listing,
 * selection and filter (2.2.0-files-page.md "Several servers").
 *
 *   { [sessionId]: { path, listing, loading, error, selection, filter, req } }
 *
 * `req` guards against out-of-order responses: only the latest load for a
 * session may write its result.
 */

export const emptyBrowser = () => ({
  path: null,
  listing: null,
  loading: false,
  error: null,
  selection: EMPTY_SELECTION,
  filter: '',
  req: 0,
});

const get = (state, id) => state[id] || emptyBrowser();

export function browsersReducer(state, action) {
  const { sessionId: id } = action;
  switch (action.type) {
    case 'load': {
      const b = get(state, id);
      return { ...state, [id]: { ...b, loading: !action.quiet, error: null, req: action.req, pendingPath: action.path ?? null } };
    }
    case 'loaded': {
      const b = get(state, id);
      if (action.req !== b.req) return state;
      const changedFolder = b.listing?.path !== action.data.path;
      const order = (action.data.entries || []).map((e) => e.path);
      return {
        ...state,
        [id]: {
          ...b,
          loading: false,
          error: null,
          listing: action.data,
          path: action.data.path,
          pendingPath: null,
          // A new folder starts with nothing selected and no filter; a
          // refresh of the same folder keeps what is still there.
          selection: changedFolder ? EMPTY_SELECTION : pruneSelection(b.selection, order),
          filter: changedFolder ? '' : b.filter,
        },
      };
    }
    case 'failed': {
      const b = get(state, id);
      if (action.req !== b.req) return state;
      return { ...state, [id]: { ...b, loading: false, error: action.error, pendingPath: null } };
    }
    case 'clearError': {
      const b = get(state, id);
      return { ...state, [id]: { ...b, error: null } };
    }
    case 'select': {
      const b = get(state, id);
      const next = typeof action.update === 'function' ? action.update(b.selection) : action.update;
      return next === b.selection ? state : { ...state, [id]: { ...b, selection: next } };
    }
    case 'filter': {
      const b = get(state, id);
      return { ...state, [id]: { ...b, filter: action.value } };
    }
    case 'remove': {
      if (!state[id]) return state;
      const { [id]: _gone, ...rest } = state;
      return rest;
    }
    default:
      return state;
  }
}
