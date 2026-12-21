import { describe, it, expect, vi, beforeEach } from 'vitest';

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() }));
vi.mock('@/services/api', () => ({ default: api }));

const fss = await import('@/services/filesSessionService');
const ft = await import('@/services/fileTransferService');
const wrap = (data) => Promise.resolve({ data: { success: true, data } });

beforeEach(() => vi.clearAllMocks());

describe('filesSessionService (contract: /api/files/sessions)', () => {
  it('open / list / keepalive / close', async () => {
    api.post.mockReturnValueOnce(wrap({ session: { id: 'f1', kind: 'files' } }));
    expect(await fss.openFilesSession({ requestId: 'r1' })).toEqual({ id: 'f1', kind: 'files' });
    expect(api.post).toHaveBeenCalledWith('/files/sessions', { requestId: 'r1' });

    api.get.mockReturnValueOnce(wrap({ sessions: [{ id: 'f1' }] }));
    expect(await fss.listFilesSessions()).toEqual([{ id: 'f1' }]);

    api.post.mockReturnValueOnce(wrap({ endsAt: 'e', idleEndsAt: 'i' }));
    expect(await fss.keepAliveFilesSession('f/1')).toEqual({ endsAt: 'e', idleEndsAt: 'i' });
    expect(api.post).toHaveBeenLastCalledWith('/files/sessions/f%2F1/keepalive');

    api.delete.mockReturnValueOnce(wrap({ session: { id: 'f1' } }));
    expect(await fss.closeFilesSession('f1')).toEqual({ id: 'f1' });
    expect(api.delete).toHaveBeenCalledWith('/files/sessions/f1');
  });
});

describe('fileTransferService additions', () => {
  it('batch mkdir with parents, split at 500', async () => {
    api.post.mockImplementation((_u, body) => wrap({ entries: body.paths.map((p) => ({ path: p })) }));
    const paths = Array.from({ length: 501 }, (_, i) => `/d/${i}`);
    const entries = await ft.makeDirectories('s1', paths);
    expect(entries).toHaveLength(501);
    expect(api.post).toHaveBeenCalledTimes(2);
    expect(api.post.mock.calls[0]).toEqual(['/terminal/sessions/s1/files/mkdir', { paths: paths.slice(0, 500), parents: true }]);
  });

  it('move, batch delete and multi-path zip', async () => {
    api.post.mockReturnValueOnce(wrap({ moved: ['/a'], failed: [] }));
    expect(await ft.moveFiles('s1', { paths: ['/a'], to: '/b' })).toEqual({ moved: ['/a'], failed: [] });
    expect(api.post).toHaveBeenLastCalledWith('/terminal/sessions/s1/files/move', { paths: ['/a'], to: '/b', overwrite: false });

    api.delete.mockReturnValueOnce(wrap({ deleted: ['/a'] }));
    expect(await ft.deleteFiles('s1', { paths: ['/a'], recursive: true })).toEqual({ deleted: ['/a'], failed: [] });
    expect(api.delete).toHaveBeenLastCalledWith('/terminal/sessions/s1/files', { data: { paths: ['/a'], recursive: true } });

    api.post.mockReturnValueOnce(wrap({ url: '/api/file-download?t=1' }));
    await ft.createZipTicket('s1', ['/a', '/b']);
    expect(api.post).toHaveBeenLastCalledWith('/terminal/sessions/s1/files/download-ticket', { kind: 'zip', paths: ['/a', '/b'] });

    api.post.mockReturnValueOnce(wrap({ url: 'x' }));
    await ft.createDownloadTicket('s1', { path: '/a', kind: 'file' });
    expect(api.post).toHaveBeenLastCalledWith('/terminal/sessions/s1/files/download-ticket', { path: '/a', kind: 'file' });
  });
});
