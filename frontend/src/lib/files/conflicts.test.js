import { describe, it, expect } from 'vitest';
import {
  splitName,
  uniqueName,
  rootConflicts,
  folderChoices,
  folderPlanOptions,
  applyFileDecision,
  splitFileConflicts,
  createConflictQueue,
} from './conflicts';

describe('names', () => {
  it('splits extensions sensibly', () => {
    expect(splitName('a.txt')).toEqual(['a', '.txt']);
    expect(splitName('backup.tar.gz')).toEqual(['backup', '.tar.gz']);
    expect(splitName('.env')).toEqual(['.env', '']);
    expect(splitName('v1.2', { isDir: true })).toEqual(['v1.2', '']);
  });

  it('uniqueName counts up, continuing an existing (n)', () => {
    expect(uniqueName('a.txt', ['b'])).toBe('a.txt');
    expect(uniqueName('a.txt', ['a.txt'])).toBe('a (1).txt');
    expect(uniqueName('a.txt', ['a.txt', 'a (1).txt'])).toBe('a (2).txt');
    expect(uniqueName('a (2).txt', new Set(['a (2).txt']))).toBe('a (3).txt');
    expect(uniqueName('site', ['site'], { isDir: true })).toBe('site (1)');
    expect(uniqueName('x.tar.gz', ['x.tar.gz'])).toBe('x (1).tar.gz');
  });
});

describe('folder conflicts', () => {
  const existing = [
    { name: 'site', type: 'dir' },
    { name: 'notes', type: 'file' },
  ];
  it('finds colliding roots and the allowed answers', () => {
    const c = rootConflicts(
      [
        { name: 'site', type: 'dir' },
        { name: 'notes', type: 'dir' },
        { name: 'new', type: 'dir' },
      ],
      existing
    );
    expect(c.map((x) => x.name)).toEqual(['site', 'notes']);
    expect(folderChoices(c[0])).toEqual(['merge', 'keepBoth', 'cancel']);
    expect(folderChoices(c[1])).toEqual(['keepBoth', 'cancel']);
  });

  it('turns answers into plan options', () => {
    const opts = folderPlanOptions({ site: 'keepBoth', notes: 'cancel', other: 'merge' }, ['site', 'site (1)']);
    expect(opts).toEqual({ renames: { site: 'site (2)' }, skipRoots: ['notes'] });
  });
});

describe('file conflicts', () => {
  const up = (name) => ({ name, dir: '/d', path: `/d/${name}` });

  it('applies replace / skip / keep both', () => {
    const taken = new Set(['a.txt']);
    expect(applyFileDecision(up('a.txt'), 'replace', taken)).toMatchObject({ overwrite: true, path: '/d/a.txt' });
    expect(applyFileDecision(up('a.txt'), 'skip', taken)).toBeNull();
    expect(applyFileDecision(up('a.txt'), 'keepBoth', taken)).toMatchObject({ name: 'a (1).txt', path: '/d/a (1).txt' });
    // the new name is now taken too
    expect(applyFileDecision(up('a.txt'), 'keepBoth', taken).name).toBe('a (2).txt');
  });

  it('splits clear vs conflicting uploads', () => {
    const r = splitFileConflicts([up('a'), up('b')], ['b']);
    expect(r.clear.map((u) => u.name)).toEqual(['a']);
    expect(r.conflicting.map((u) => u.name)).toEqual(['b']);
  });

  it('conflict queue with apply-to-all', () => {
    const q = createConflictQueue([up('1'), up('2'), up('3'), up('4')]);
    expect(q.next().name).toBe('1');
    expect(q.answer('skip').name).toBe('2');
    expect(q.answer('replace', true)).toBeNull();
    expect(q.remaining).toBe(0);
    expect(q.policy).toBe('replace');
    expect(q.results.map((r) => `${r.upload.name}:${r.decision}`)).toEqual(['1:skip', '2:replace', '3:replace', '4:replace']);
  });
});
