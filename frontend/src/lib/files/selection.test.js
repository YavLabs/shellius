import { describe, it, expect } from 'vitest';
import {
  EMPTY_SELECTION,
  clickSelect,
  toggleSelect,
  selectAll,
  toggleAll,
  allSelected,
  someSelected,
  moveFocus,
  pruneSelection,
  orderedSelection,
  rangeBetween,
} from './selection';

const order = ['/a', '/b', '/c', '/d', '/e'];

describe('selection model', () => {
  it('plain click selects only that item and sets the anchor', () => {
    let s = clickSelect(EMPTY_SELECTION, '/b', { order });
    s = clickSelect(s, '/d', { order });
    expect(s.selected).toEqual(['/d']);
    expect(s.anchor).toBe('/d');
  });

  it('Ctrl/Cmd click toggles without clearing others', () => {
    let s = clickSelect(EMPTY_SELECTION, '/a', { order });
    s = clickSelect(s, '/c', { order, toggle: true });
    expect(s.selected).toEqual(['/a', '/c']);
    s = clickSelect(s, '/a', { order, toggle: true });
    expect(s.selected).toEqual(['/c']);
    expect(s.anchor).toBe('/a');
  });

  it('Shift click selects the range from the anchor, either direction', () => {
    let s = clickSelect(EMPTY_SELECTION, '/b', { order });
    s = clickSelect(s, '/d', { order, range: true });
    expect(s.selected).toEqual(['/b', '/c', '/d']);
    s = clickSelect(s, '/a', { order, range: true });
    expect(s.selected).toEqual(['/a', '/b']);
    expect(s.anchor).toBe('/b');
  });

  it('Ctrl+Shift adds a range to the selection', () => {
    let s = clickSelect(EMPTY_SELECTION, '/a', { order });
    s = clickSelect(s, '/d', { order, toggle: true });
    s = clickSelect(s, '/e', { order, toggle: true, range: true });
    expect(s.selected).toEqual(['/a', '/d', '/e']);
  });

  it('Shift click without an anchor selects just the item', () => {
    const s = clickSelect(EMPTY_SELECTION, '/c', { order, range: true });
    expect(s.selected).toEqual(['/c']);
  });

  it('checkbox toggles one item; shift-checkbox adds a range', () => {
    let s = toggleSelect(EMPTY_SELECTION, '/b', { order });
    s = toggleSelect(s, '/d', { order, range: true });
    expect(s.selected).toEqual(['/b', '/c', '/d']);
  });

  it('select all / toggle all / flags', () => {
    let s = selectAll(EMPTY_SELECTION, order);
    expect(allSelected(s, order)).toBe(true);
    s = toggleAll(s, order);
    expect(s.selected).toEqual([]);
    expect(someSelected(s, order)).toBe(false);
    s = toggleAll(clickSelect(s, '/a', { order }), order);
    expect(s.selected).toEqual(order);
    expect(allSelected(EMPTY_SELECTION, [])).toBe(false);
  });

  it('keyboard focus moves and Shift+Arrow extends from the anchor', () => {
    let s = clickSelect(EMPTY_SELECTION, '/b', { order });
    s = moveFocus(s, order, { step: 1 });
    expect(s.focus).toBe('/c');
    expect(s.selected).toEqual(['/b']);
    s = moveFocus(s, order, { step: 1, extend: true });
    expect(s.selected).toEqual(['/b', '/c', '/d']);
    s = moveFocus(s, order, { to: 'first' });
    expect(s.focus).toBe('/a');
    s = moveFocus(s, order, { to: 'last' });
    expect(s.focus).toBe('/e');
    s = moveFocus(s, order, { step: 10 });
    expect(s.focus).toBe('/e');
  });

  it('moveFocus with no focus starts at the first / last item', () => {
    expect(moveFocus(EMPTY_SELECTION, order, { step: 1 }).focus).toBe('/a');
    expect(moveFocus(EMPTY_SELECTION, order, { step: -1 }).focus).toBe('/e');
    expect(moveFocus(EMPTY_SELECTION, [], { step: 1 })).toBe(EMPTY_SELECTION);
  });

  it('prune drops ids that disappeared, and keeps identity when nothing changed', () => {
    const s = { selected: ['/a', '/x'], anchor: '/x', focus: '/a' };
    expect(pruneSelection(s, order)).toEqual({ selected: ['/a'], anchor: null, focus: '/a' });
    const same = { selected: ['/a'], anchor: '/a', focus: '/a' };
    expect(pruneSelection(same, order)).toBe(same);
  });

  it('orderedSelection follows on-screen order', () => {
    expect(orderedSelection({ selected: ['/d', '/a'] }, order)).toEqual(['/a', '/d']);
  });

  it('rangeBetween handles unknown ids', () => {
    expect(rangeBetween(order, '/zz', '/b')).toEqual(['/b']);
    expect(rangeBetween(order, '/a', '/zz')).toEqual([]);
  });
});
