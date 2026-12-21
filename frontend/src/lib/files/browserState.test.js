import { describe, it, expect } from 'vitest';
import { browsersReducer } from './browserState';

const listing = (path, names) => ({ path, entries: names.map((n) => ({ name: n, path: `${path}/${n}`, type: 'file' })) });

describe('browsersReducer — per-server state', () => {
  it('keeps each session separate', () => {
    let s = {};
    s = browsersReducer(s, { type: 'load', sessionId: 'a', req: 1 });
    s = browsersReducer(s, { type: 'loaded', sessionId: 'a', req: 1, data: listing('/a', ['x']) });
    s = browsersReducer(s, { type: 'load', sessionId: 'b', req: 1 });
    s = browsersReducer(s, { type: 'loaded', sessionId: 'b', req: 1, data: listing('/b', ['y']) });
    s = browsersReducer(s, { type: 'select', sessionId: 'a', update: { selected: ['/a/x'], anchor: '/a/x', focus: '/a/x' } });
    expect(s.a.path).toBe('/a');
    expect(s.b.path).toBe('/b');
    expect(s.a.selection.selected).toEqual(['/a/x']);
    expect(s.b.selection.selected).toEqual([]);
  });

  it('ignores stale responses', () => {
    let s = browsersReducer({}, { type: 'load', sessionId: 'a', req: 1 });
    s = browsersReducer(s, { type: 'load', sessionId: 'a', req: 2 });
    s = browsersReducer(s, { type: 'loaded', sessionId: 'a', req: 1, data: listing('/old', []) });
    expect(s.a.listing).toBeNull();
    s = browsersReducer(s, { type: 'failed', sessionId: 'a', req: 1, error: new Error('x') });
    expect(s.a.error).toBeNull();
    s = browsersReducer(s, { type: 'loaded', sessionId: 'a', req: 2, data: listing('/new', []) });
    expect(s.a.path).toBe('/new');
  });

  it('refresh of the same folder prunes the selection; a new folder clears it and the filter', () => {
    let s = browsersReducer({}, { type: 'load', sessionId: 'a', req: 1 });
    s = browsersReducer(s, { type: 'loaded', sessionId: 'a', req: 1, data: listing('/a', ['x', 'y']) });
    s = browsersReducer(s, { type: 'select', sessionId: 'a', update: { selected: ['/a/x', '/a/y'], anchor: null, focus: null } });
    s = browsersReducer(s, { type: 'filter', sessionId: 'a', value: 'x' });
    s = browsersReducer(s, { type: 'load', sessionId: 'a', req: 2, quiet: true });
    expect(s.a.loading).toBe(false);
    s = browsersReducer(s, { type: 'loaded', sessionId: 'a', req: 2, data: listing('/a', ['x']) });
    expect(s.a.selection.selected).toEqual(['/a/x']);
    expect(s.a.filter).toBe('x');
    s = browsersReducer(s, { type: 'load', sessionId: 'a', req: 3 });
    s = browsersReducer(s, { type: 'loaded', sessionId: 'a', req: 3, data: listing('/a/sub', ['z']) });
    expect(s.a.selection.selected).toEqual([]);
    expect(s.a.filter).toBe('');
  });

  it('remove forgets a session', () => {
    const s = browsersReducer({ a: {} }, { type: 'remove', sessionId: 'a' });
    expect(s).toEqual({});
  });
});
