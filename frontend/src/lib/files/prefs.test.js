import { describe, it, expect, beforeEach } from 'vitest';
import { loadViewMode, saveViewMode, loadRecent, saveRecent, pushRecent, clearFilesData, RECENT_MAX } from './prefs';

describe('files prefs', () => {
  beforeEach(() => localStorage.clear());

  it('view mode is remembered per user', () => {
    expect(loadViewMode('u1')).toBe('list');
    saveViewMode('u1', 'grid');
    expect(loadViewMode('u1')).toBe('grid');
    expect(loadViewMode('u2')).toBe('list');
  });

  it('recent locations: newest first, deduped, capped', () => {
    let list = [];
    for (let i = 0; i < 12; i += 1) list = pushRecent(list, { serverId: 's', path: `/p${i}` });
    expect(list.length).toBe(RECENT_MAX);
    list = pushRecent(list, { serverId: 's', path: '/p5' });
    expect(list[0].path).toBe('/p5');
    expect(list.filter((r) => r.path === '/p5').length).toBe(1);
    saveRecent('u1', list);
    expect(loadRecent('u1')[0].path).toBe('/p5');
    expect(loadRecent('u2')).toEqual([]);
  });

  it('tolerates garbage in storage', () => {
    localStorage.setItem('shellius.files.recent:u1', '{bad');
    expect(loadRecent('u1')).toEqual([]);
  });
  it('sign-out clears every recent list (servers + paths), keeps the view choice', () => {
    saveRecent('u1', [{ serverId: 's1', path: '/etc' }]);
    saveRecent('u2', [{ host: 'h', path: '/root' }]);
    saveViewMode('u1', 'grid');
    localStorage.setItem('unrelated', 'x');
    clearFilesData();
    expect(loadRecent('u1')).toEqual([]);
    expect(loadRecent('u2')).toEqual([]);
    expect(Object.keys(localStorage).filter((k) => k.startsWith('shellius.files.recent:'))).toEqual([]);
    expect(loadViewMode('u1')).toBe('grid');
    expect(localStorage.getItem('unrelated')).toBe('x');
  });
});
