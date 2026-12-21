import { describe, it, expect } from 'vitest';
import { actionState, contextMenuModel, dropState, modeBadge, readOnlyReason, NONE_REASON } from './actions';

const file = { name: 'a.txt', path: '/a.txt', type: 'file' };
const dir = { name: 'logs', path: '/logs', type: 'dir' };
const link = { name: 'l', path: '/l', type: 'symlink' };

describe('actionState — mode-based disabling', () => {
  it('FULL allows everything that fits the selection', () => {
    const ctx = { mode: 'FULL', entries: [file] };
    for (const a of ['open', 'download', 'move', 'rename', 'delete', 'copyPath', 'newFolder', 'upload', 'uploadFolder']) {
      expect(actionState(a, ctx).enabled).toBe(true);
    }
  });

  it('DOWNLOAD disables changes with the reason, keeps downloads', () => {
    const ctx = { mode: 'DOWNLOAD', entries: [file] };
    expect(actionState('download', ctx).enabled).toBe(true);
    for (const a of ['move', 'rename', 'delete', 'newFolder', 'upload', 'uploadFolder']) {
      const st = actionState(a, ctx);
      expect(st.enabled).toBe(false);
      expect(st.reason).toMatch(/Download only/);
    }
    expect(actionState('upload', { mode: 'DOWNLOAD', authMethod: 'quick_connect' }).reason).toMatch(/Quick Connect/);
  });

  it('NONE disables downloads too', () => {
    expect(actionState('download', { mode: 'NONE', entries: [file] }).reason).toBe(NONE_REASON);
    expect(actionState('downloadZip', { mode: 'NONE', entries: [dir] }).enabled).toBe(false);
    expect(actionState('upload', { mode: 'NONE' }).reason).toBe(NONE_REASON);
  });

  it('download vs zip by selection', () => {
    expect(actionState('download', { mode: 'FULL', entries: [dir] }).enabled).toBe(false);
    expect(actionState('downloadZip', { mode: 'FULL', entries: [dir] }).enabled).toBe(true);
    expect(actionState('downloadZip', { mode: 'FULL', entries: [file] }).enabled).toBe(false);
    expect(actionState('downloadZip', { mode: 'FULL', entries: [file, dir] }).enabled).toBe(true);
    expect(actionState('downloadZip', { mode: 'FULL', entries: [file, link] }).enabled).toBe(false);
    const many = Array.from({ length: 1001 }, (_, i) => ({ ...file, path: `/${i}` }));
    expect(actionState('downloadZip', { mode: 'FULL', entries: many }).reason).toMatch(/1,000/);
  });

  it('rename needs exactly one', () => {
    expect(actionState('rename', { mode: 'FULL', entries: [file, dir] }).enabled).toBe(false);
    expect(actionState('delete', { mode: 'FULL', entries: [] }).enabled).toBe(false);
  });

  it('drop targets follow the mode', () => {
    expect(dropState({ mode: 'FULL' }).enabled).toBe(true);
    expect(dropState({ mode: 'DOWNLOAD', kind: 'external' }).reason).toMatch(/^Uploading is not allowed/);
    expect(dropState({ mode: 'DOWNLOAD', kind: 'internal' }).reason).toMatch(/^Moving is not allowed/);
    expect(dropState({ mode: 'NONE' }).enabled).toBe(false);
  });

  it('badges and reasons', () => {
    expect(modeBadge('FULL').tone).toBe('success');
    expect(modeBadge('DOWNLOAD').label).toBe('Download only');
    expect(readOnlyReason({ authMethod: 'certificate' })).toMatch(/access request/);
  });
});

describe('contextMenuModel', () => {
  const ids = (groups) => groups.flat().map((i) => i.id);

  it('background menu: new folder, uploads, refresh', () => {
    const m = contextMenuModel('background', { mode: 'FULL' });
    expect(ids(m)).toEqual(['newFolder', 'upload', 'uploadFolder', 'refresh']);
    const ro = contextMenuModel('background', { mode: 'DOWNLOAD' });
    expect(ro.flat().find((i) => i.id === 'upload').enabled).toBe(false);
    expect(ro.flat().find((i) => i.id === 'refresh').enabled).toBe(true);
  });

  it('single file: open=Download, no zip; folder: Open + zip', () => {
    const f = contextMenuModel('item', { mode: 'FULL', entries: [file] });
    expect(ids(f)).toEqual(['open', 'rename', 'move', 'copyPath', 'details', 'delete']);
    expect(f[0][0].label).toBe('Download');
    const d = contextMenuModel('item', { mode: 'FULL', entries: [dir] });
    expect(ids(d)).toContain('downloadZip');
    expect(d[0][0].label).toBe('Open');
  });

  it('multi-selection labels and disabled rename', () => {
    const m = contextMenuModel('item', { mode: 'FULL', entries: [file, dir] });
    const flat = m.flat();
    expect(flat.find((i) => i.id === 'downloadZip').label).toBe('Download 2 items as zip');
    expect(flat.find((i) => i.id === 'rename').enabled).toBe(false);
    expect(flat.find((i) => i.id === 'delete').label).toBe('Delete 2 items');
    expect(flat.find((i) => i.id === 'delete').destructive).toBe(true);
  });

  it('download-only: changes disabled with reasons', () => {
    const flat = contextMenuModel('item', { mode: 'DOWNLOAD', entries: [file] }).flat();
    expect(flat.find((i) => i.id === 'open').enabled).toBe(true);
    for (const id of ['rename', 'move', 'delete']) {
      expect(flat.find((i) => i.id === id).enabled).toBe(false);
      expect(flat.find((i) => i.id === id).reason).toBeTruthy();
    }
  });
});
