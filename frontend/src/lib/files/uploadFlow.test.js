import { describe, it, expect, vi } from 'vitest';
import { prepareUpload } from './uploadFlow';
import { treeFromFileList } from './folderTree';

const rel = (name, path, size = 1) => {
  const f = new File(['x'.repeat(size)], name);
  Object.defineProperty(f, 'webkitRelativePath', { value: path });
  return f;
};
const existing = [
  { name: 'site', type: 'dir' },
  { name: 'notes.md', type: 'file' },
  { name: 'a.txt', type: 'file' },
];

describe('prepareUpload — conflict resolution flow', () => {
  it('no conflicts: plan straight through, folder files grouped by root', async () => {
    const ask = vi.fn();
    const tree = treeFromFileList([rel('i.html', 'web/i.html'), rel('b.css', 'web/css/b.css'), new File(['z'], 'z.txt')]);
    const r = await prepareUpload({ destDir: '/d', tree, existing, ask });
    expect(ask).not.toHaveBeenCalled();
    expect(r.mkdirs).toEqual(['/d/web', '/d/web/css']);
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0].name).toBe('web');
    expect(r.groups[0].uploads.map((u) => u.path)).toEqual(['/d/web/i.html', '/d/web/css/b.css']);
    expect(r.loose.map((u) => u.path)).toEqual(['/d/z.txt']);
  });

  it('existing folder: Merge keeps the name; Keep both renames; Cancel drops it', async () => {
    const tree = treeFromFileList([rel('i.html', 'site/i.html')]);
    const merge = await prepareUpload({ destDir: '/d', tree, existing, ask: async () => ({ decision: 'merge' }) });
    expect(merge.groups[0].uploads[0].path).toBe('/d/site/i.html');
    const both = await prepareUpload({ destDir: '/d', tree, existing, ask: async () => ({ decision: 'keepBoth' }) });
    expect(both.mkdirs).toEqual(['/d/site (1)']);
    expect(both.groups[0].uploads[0].path).toBe('/d/site (1)/i.html');
    const cancel = await prepareUpload({ destDir: '/d', tree, existing, ask: async () => ({ decision: 'cancel' }) });
    expect(cancel.groups).toEqual([]);
    expect(cancel.mkdirs).toEqual([]);
  });

  it('a folder named like an existing file cannot merge', async () => {
    const ask = vi.fn(async () => ({ decision: 'keepBoth' }));
    const tree = treeFromFileList([rel('x', 'notes.md/x')]);
    await prepareUpload({ destDir: '/d', tree, existing, ask });
    expect(ask.mock.calls[0][0].choices).toEqual(['keepBoth', 'cancel']);
  });

  it('file conflicts: Replace / Skip / Keep both, and apply to all', async () => {
    const tree = treeFromFileList([new File(['1'], 'notes.md'), new File(['2'], 'a.txt'), new File(['3'], 'new.txt')]);
    const answers = [{ decision: 'replace' }, { decision: 'keepBoth' }];
    const ask = vi.fn(async () => answers.shift());
    const r = await prepareUpload({ destDir: '/d', tree, existing, ask });
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[0][0]).toMatchObject({ kind: 'file', name: 'notes.md', remaining: 1 });
    const byName = Object.fromEntries(r.loose.map((u) => [u.name, u]));
    expect(byName['notes.md'].overwrite).toBe(true);
    expect(byName['a (1).txt'].path).toBe('/d/a (1).txt');
    expect(byName['new.txt']).toBeTruthy();

    const all = vi.fn(async () => ({ decision: 'skip', applyAll: true }));
    const r2 = await prepareUpload({ destDir: '/d', tree, existing, ask: all });
    expect(all).toHaveBeenCalledTimes(1);
    expect(r2.skipped).toBe(2);
    expect(r2.loose.map((u) => u.name)).toEqual(['new.txt']);
  });

  it('apply-to-all on folders; merge falls back to keep both for file collisions', async () => {
    const tree = treeFromFileList([rel('1', 'site/1'), rel('2', 'notes.md/2')]);
    const ask = vi.fn(async () => ({ decision: 'merge', applyAll: true }));
    const r = await prepareUpload({ destDir: '/d', tree, existing, ask });
    expect(ask).toHaveBeenCalledTimes(1);
    const roots = r.groups.map((g) => g.name).sort();
    expect(roots).toEqual(['notes.md (1)', 'site']); // folders never split an extension
  });

  it('refuses files over the size limit up front', async () => {
    const tree = treeFromFileList([new File(['x'.repeat(20)], 'big.bin'), new File(['x'], 'ok.txt')]);
    const r = await prepareUpload({ destDir: '/d', tree, existing: [], ask: vi.fn(), maxBytes: 10 });
    expect(r.tooBig.map((u) => u.name)).toEqual(['big.bin']);
    expect(r.loose.map((u) => u.name)).toEqual(['ok.txt']);
  });
});
