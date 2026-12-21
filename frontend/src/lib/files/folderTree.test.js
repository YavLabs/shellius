import { describe, it, expect } from 'vitest';
import { treeFromFileList, captureDrop, dropHasFolder, treeFromCapturedDrop, planUpload, totalBytes } from './folderTree';

const fileWith = (name, rel, size = 1) => {
  const f = new File(['x'.repeat(size)], name);
  Object.defineProperty(f, 'webkitRelativePath', { value: rel });
  return f;
};

// Minimal FileSystemEntry fakes (webkitGetAsEntry), with readEntries paging.
function fileEntry(name, size = 1) {
  return { name, isFile: true, isDirectory: false, file: (ok) => ok(new File(['y'.repeat(size)], name)) };
}
function dirEntry(name, children, pageSize = 2) {
  return {
    name,
    isFile: false,
    isDirectory: true,
    createReader() {
      let i = 0;
      return {
        readEntries(ok) {
          const batch = children.slice(i, i + pageSize);
          i += pageSize;
          setTimeout(() => ok(batch), 0);
        },
      };
    },
  };
}

describe('treeFromFileList (webkitRelativePath)', () => {
  it('builds dirs (parents first) and roots', () => {
    const t = treeFromFileList([
      fileWith('a.txt', 'photos/a.txt'),
      fileWith('b.jpg', 'photos/2024/jan/b.jpg'),
      fileWith('c.txt', 'photos/2024/c.txt'),
    ]);
    expect(t.roots).toEqual([{ name: 'photos', type: 'dir' }]);
    expect(t.dirs).toEqual(['photos', 'photos/2024', 'photos/2024/jan']);
    expect(t.files.map((f) => f.relPath)).toEqual(['photos/a.txt', 'photos/2024/jan/b.jpg', 'photos/2024/c.txt']);
  });

  it('plain picks (no relative path) are top-level files', () => {
    const t = treeFromFileList([new File(['1'], 'one.txt'), new File(['2'], 'two.txt')]);
    expect(t.roots).toEqual([
      { name: 'one.txt', type: 'file' },
      { name: 'two.txt', type: 'file' },
    ]);
    expect(t.dirs).toEqual([]);
  });

  it('cleans "..", "." and backslashes out of relative paths', () => {
    const t = treeFromFileList([fileWith('x', '../a/./b\\x')]);
    expect(t.files[0].relPath).toBe('a/b/x');
  });
});

describe('drops (webkitGetAsEntry)', () => {
  it('captureDrop prefers entries and detects folders', () => {
    const entry = dirEntry('d', []);
    const dt = { items: [{ kind: 'file', webkitGetAsEntry: () => entry }], files: [] };
    const cap = captureDrop(dt);
    expect(cap.entries).toEqual([entry]);
    expect(dropHasFolder(cap)).toBe(true);
    const plain = captureDrop({ items: [], files: [new File(['a'], 'a')] });
    expect(plain.files.length).toBe(1);
    expect(dropHasFolder(plain)).toBe(false);
  });

  it('walks folders recursively, paging readEntries, keeping empty folders', async () => {
    const cap = {
      entries: [
        dirEntry('site', [fileEntry('index.html'), fileEntry('a.css'), dirEntry('img', [fileEntry('logo.png', 3)]), dirEntry('empty', [])]),
        fileEntry('loose.txt'),
      ],
      files: [],
    };
    const t = await treeFromCapturedDrop(cap);
    expect(t.dirs).toEqual(['site', 'site/empty', 'site/img']);
    expect(t.files.map((f) => f.relPath).sort()).toEqual(['loose.txt', 'site/a.css', 'site/img/logo.png', 'site/index.html']);
    expect(t.roots).toEqual(
      expect.arrayContaining([
        { name: 'site', type: 'dir' },
        { name: 'loose.txt', type: 'file' },
      ])
    );
    expect(t.skipped).toBe(0);
    expect(totalBytes(t.files)).toBe(6);
  });

  it('counts unreadable files as skipped', async () => {
    const bad = { name: 'bad', isFile: true, isDirectory: false, file: (_ok, fail) => fail(new Error('nope')) };
    const t = await treeFromCapturedDrop({ entries: [dirEntry('d', [bad, fileEntry('ok')])], files: [] });
    expect(t.skipped).toBe(1);
    expect(t.files.length).toBe(1);
  });

  it('refuses absurdly large trees', async () => {
    const big = dirEntry('big', Array.from({ length: 10 }, (_, i) => fileEntry(`f${i}`)), 100);
    await expect(treeFromCapturedDrop({ entries: [big], files: [] }, { limit: 3 })).rejects.toMatchObject({ code: 'TOO_MANY_ITEMS' });
  });
});

describe('planUpload', () => {
  const tree = treeFromFileList([fileWith('a', 'proj/a'), fileWith('b', 'proj/src/b'), fileWith('c', 'other/c'), new File(['z'], 'z.txt')]);

  it('maps to absolute mkdirs and upload targets', () => {
    const plan = planUpload('/home/me', tree);
    expect(plan.mkdirs).toEqual(['/home/me/other', '/home/me/proj', '/home/me/proj/src']);
    const b = plan.uploads.find((u) => u.name === 'b');
    expect(b).toMatchObject({ path: '/home/me/proj/src/b', dir: '/home/me/proj/src', root: 'proj' });
    const z = plan.uploads.find((u) => u.name === 'z.txt');
    expect(z).toMatchObject({ path: '/home/me/z.txt', dir: '/home/me' });
  });

  it('applies root renames (keep both) and skipped roots (cancel)', () => {
    const plan = planUpload('/', tree, { renames: { proj: 'proj (1)' }, skipRoots: ['other'] });
    expect(plan.mkdirs).toEqual(['/proj (1)', '/proj (1)/src']);
    expect(plan.uploads.map((u) => u.path).sort()).toEqual(['/proj (1)/a', '/proj (1)/src/b', '/z.txt']);
  });
});
