import { describe, it, expect } from 'vitest';
import { entryKind, extensionOf, sortEntries, filterEntries, visibleEntries, permissionString, kindLabel } from './entries';

const e = (name, type = 'file', size = 0, mtime = '2026-01-01T00:00:00Z') => ({ name, path: `/x/${name}`, type, size, mtime });

describe('entries', () => {
  it('kinds by extension', () => {
    expect(entryKind(e('logs', 'dir'))).toBe('folder');
    expect(entryKind(e('release.tar.gz'))).toBe('archive');
    expect(entryKind(e('.env.sample'))).toBe('config');
    expect(entryKind(e('app.py'))).toBe('code');
    expect(entryKind(e('Makefile'))).toBe('file');
    expect(entryKind(e('id_ed25519.pub'))).toBe('key');
    expect(entryKind(e('l', 'symlink'))).toBe('symlink');
    expect(kindLabel('archive')).toBe('Archive');
    expect(extensionOf('a.')).toBe('');
  });

  it('folders first in both directions, then by key', () => {
    const list = [e('b.txt', 'file', 5), e('zdir', 'dir'), e('a.txt', 'file', 50), e('adir', 'dir')];
    expect(sortEntries(list).map((x) => x.name)).toEqual(['adir', 'zdir', 'a.txt', 'b.txt']);
    expect(sortEntries(list, { key: 'name', dir: 'desc' }).map((x) => x.name)).toEqual(['zdir', 'adir', 'b.txt', 'a.txt']);
    expect(sortEntries(list, { key: 'size', dir: 'desc' }).map((x) => x.name)).toEqual(['zdir', 'adir', 'a.txt', 'b.txt']);
  });

  it('sorts by modified and natural numbers', () => {
    const list = [e('f10'), e('f2'), e('old', 'file', 0, '2020-01-01T00:00:00Z')];
    expect(sortEntries(list).map((x) => x.name)).toEqual(['f2', 'f10', 'old']);
    expect(sortEntries(list, { key: 'mtime', dir: 'asc' })[0].name).toBe('old');
  });

  it('filters case-insensitively', () => {
    const list = [e('Report.PDF'), e('notes.md')];
    expect(filterEntries(list, 'report').map((x) => x.name)).toEqual(['Report.PDF']);
    expect(filterEntries(list, '  ')).toBe(list);
    expect(visibleEntries(list, { query: 'o' }).length).toBe(2);
  });

  it('permission strings', () => {
    expect(permissionString('0755', 'dir')).toBe('drwxr-xr-x');
    expect(permissionString('0644', 'file')).toBe('-rw-r--r--');
    expect(permissionString('', 'file')).toBe('');
  });
});
