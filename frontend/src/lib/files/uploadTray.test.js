import { describe, it, expect } from 'vitest';
import { aggregate, trayRows, trayHeadline, hasRunningUploads, announcement } from './uploadTray';

const it_ = (id, state, size, done = 0, extra = {}) => ({ id, name: id, state, size, progress: { bytesDone: done, speed: state === 'uploading' ? 100 : 0 }, ...extra });

describe('upload tray model', () => {
  it('aggregates bytes, speed, eta and counts (cancelled excluded from bytes)', () => {
    const a = aggregate([it_('a', 'uploading', 1000, 500), it_('b', 'done', 500), it_('c', 'cancelled', 9999), it_('d', 'queued', 500)]);
    expect(a.totalBytes).toBe(2000);
    expect(a.bytesDone).toBe(1000);
    expect(a.pct).toBe(50);
    expect(a.speed).toBe(100);
    expect(a.eta).toBe(10);
    expect(a.counts).toMatchObject({ running: 1, done: 1, cancelled: 1, queued: 1 });
    expect(a.state).toBe('uploading');
  });

  it('aggregate state priorities', () => {
    expect(aggregate([it_('a', 'paused', 1), it_('b', 'done', 1)]).state).toBe('paused');
    expect(aggregate([it_('a', 'error', 1), it_('b', 'done', 1)]).state).toBe('error');
    expect(aggregate([it_('a', 'conflict', 1)]).state).toBe('conflict');
    expect(aggregate([it_('a', 'done', 0)]).pct).toBe(100);
    expect(aggregate([it_('a', 'cancelled', 1)]).state).toBe('cancelled');
  });

  it('groups folder uploads into one row, keeps loose files separate, in order', () => {
    const rows = trayRows([
      it_('f1', 'done', 1),
      it_('g1a', 'uploading', 10, 5, { groupId: 'g1', groupName: 'site' }),
      it_('f2', 'queued', 1),
      it_('g1b', 'queued', 10, 0, { groupId: 'g1', groupName: 'site' }),
    ]);
    expect(rows.map((r) => r.kind)).toEqual(['file', 'folder', 'file']);
    expect(rows[1].name).toBe('site');
    expect(rows[1].items.length).toBe(2);
    expect(rows[1].agg.pct).toBe(25);
  });

  it('headline', () => {
    expect(trayHeadline(trayRows([it_('a', 'uploading', 1), it_('b', 'done', 1), it_('c', 'queued', 1)]))).toBe('Uploading 2 of 3');
    expect(trayHeadline(trayRows([it_('a', 'done', 1), it_('b', 'done', 1)]))).toBe('2 uploads complete');
    expect(trayHeadline(trayRows([it_('a', 'error', 1), it_('b', 'done', 1)]))).toBe('1 upload failed');
    expect(trayHeadline(trayRows([it_('a', 'conflict', 1)]))).toBe('1 upload needs a decision');
    expect(trayHeadline(trayRows([it_('a', 'paused', 1)]))).toBe('Uploads paused');
  });

  it('running detection and announcements', () => {
    expect(hasRunningUploads([it_('a', 'done', 1)])).toBe(false);
    expect(hasRunningUploads([it_('a', 'paused', 1)])).toBe(true);
    expect(announcement([it_('a', 'uploading', 1)], [it_('a', 'done', 1)])).toBe('a uploaded.');
    expect(announcement([it_('a', 'uploading', 1)], [it_('a', 'error', 1)])).toBe('a failed to upload.');
    expect(announcement([it_('a', 'done', 1)], [it_('a', 'done', 1)])).toBe('');
  });
});
