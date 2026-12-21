/**
 * Selection model for the Files page (list and grid share it).
 *
 * State: { selected: string[], anchor: string|null, focus: string|null }
 *   selected  ids (entry paths) in selection order
 *   anchor    where a Shift-range starts (last plain or Ctrl/Cmd click)
 *   focus     the keyboard cursor (roving tabindex)
 *
 * Pure: every function takes the state plus the ids in on-screen order
 * (`order`) and returns a new state, so the rules are unit tested directly
 * and the components only translate events.
 */

export const EMPTY_SELECTION = Object.freeze({ selected: [], anchor: null, focus: null });

const uniq = (ids) => [...new Set(ids)];

/** The ids between a and b (inclusive) in `order`; [b] if either is missing. */
export function rangeBetween(order, a, b) {
  const i = order.indexOf(a);
  const j = order.indexOf(b);
  if (i === -1 || j === -1) return j === -1 ? [] : [b];
  const [lo, hi] = i <= j ? [i, j] : [j, i];
  return order.slice(lo, hi + 1);
}

/**
 * A click on `id`.
 *   plain        select only it (anchor = it)
 *   Ctrl / Cmd   toggle it (anchor = it)
 *   Shift        select anchor..it, replacing the selection
 *   Ctrl+Shift   add anchor..it to the selection
 */
export function clickSelect(state, id, { order = [], toggle = false, range = false } = {}) {
  if (range) {
    const anchor = state.anchor && order.includes(state.anchor) ? state.anchor : id;
    const span = rangeBetween(order, anchor, id);
    const selected = toggle ? uniq([...state.selected, ...span]) : span;
    return { selected, anchor, focus: id };
  }
  if (toggle) {
    const has = state.selected.includes(id);
    return {
      selected: has ? state.selected.filter((x) => x !== id) : [...state.selected, id],
      anchor: id,
      focus: id,
    };
  }
  return { selected: [id], anchor: id, focus: id };
}

/** Checkbox: toggle one id without touching the rest (Shift on a checkbox = range add). */
export function toggleSelect(state, id, { order = [], range = false } = {}) {
  if (range && state.anchor) return clickSelect(state, id, { order, toggle: true, range: true });
  return clickSelect(state, id, { order, toggle: true });
}

export function selectAll(state, order) {
  return { selected: [...order], anchor: state.anchor ?? order[0] ?? null, focus: state.focus ?? order[0] ?? null };
}

export function clearSelection(state) {
  return { selected: [], anchor: null, focus: state.focus };
}

/** Header checkbox: none/some → all, all → none. */
export function toggleAll(state, order) {
  return allSelected(state, order) ? clearSelection(state) : selectAll(state, order);
}

export const allSelected = (state, order) => order.length > 0 && order.every((id) => state.selected.includes(id));
export const someSelected = (state, order) => order.some((id) => state.selected.includes(id));
export const isSelected = (state, id) => state.selected.includes(id);

/**
 * Arrow keys / Home / End move the focus; with Shift they extend the
 * selection from the anchor, without it they only move the cursor (Space
 * then toggles, like a listbox with multi-select). `step` = +1/-1 for list,
 * ±columns for grid rows.
 */
export function moveFocus(state, order, { step = 0, to = null, extend = false } = {}) {
  if (order.length === 0) return state;
  let idx;
  if (to === 'first') idx = 0;
  else if (to === 'last') idx = order.length - 1;
  else {
    const cur = state.focus ? order.indexOf(state.focus) : -1;
    idx = cur === -1 ? (step >= 0 ? 0 : order.length - 1) : Math.min(order.length - 1, Math.max(0, cur + step));
  }
  const focus = order[idx];
  if (extend) {
    const anchor = state.anchor && order.includes(state.anchor) ? state.anchor : state.focus || focus;
    return { selected: rangeBetween(order, anchor, focus), anchor, focus };
  }
  return { ...state, focus };
}

/** Entries changed (refresh, delete, move): forget ids that are gone. */
export function pruneSelection(state, order) {
  const present = new Set(order);
  const selected = state.selected.filter((id) => present.has(id));
  const anchor = present.has(state.anchor) ? state.anchor : null;
  const focus = present.has(state.focus) ? state.focus : null;
  if (selected.length === state.selected.length && anchor === state.anchor && focus === state.focus) return state;
  return { selected, anchor, focus };
}

/** Selected ids in on-screen order (actions and drag previews use this). */
export function orderedSelection(state, order) {
  const set = new Set(state.selected);
  return order.filter((id) => set.has(id));
}
