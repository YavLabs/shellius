import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';

/**
 * FilesPanel against a mocked file-transfer service and a mocked chunked
 * uploader. What is under test is the panel's own behaviour: which controls a
 * session mode offers, how contract error codes read, and how an upload row
 * moves through progress / pause / overwrite. The uploader itself has its own
 * tests (lib/chunkedUpload.test.js).
 */

const svc = vi.hoisted(() => ({
  listFiles: vi.fn(),
  makeDirectory: vi.fn(),
  makeDirectories: vi.fn(),
  renameFile: vi.fn(),
  deleteFile: vi.fn(),
  createDownloadTicket: vi.fn(),
}));
vi.mock('@/services/fileTransferService', () => svc);

const up = vi.hoisted(() => ({ created: [] }));
vi.mock('@/lib/chunkedUpload', () => ({
  createChunkedUpload: (opts) => {
    let settle;
    const promise = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    const fake = {
      opts,
      state: 'idle',
      start: vi.fn(() => promise),
      pause: vi.fn(() => {
        fake.state = 'paused';
        opts.onStateChange?.('paused');
      }),
      resume: vi.fn(),
      cancel: vi.fn(() => {
        fake.state = 'cancelled';
      }),
      retry: vi.fn(() => promise),
      emit(state, progress) {
        fake.state = state;
        if (progress) opts.onProgress?.(progress);
        opts.onStateChange?.(state);
      },
      settle,
    };
    up.created.push(fake);
    return fake;
  },
}));

const { default: FilesPanel } = await import('@/components/workspace/FilesPanel');

const apiErr = (status, code) =>
  Object.assign(new Error(code), { response: { status, data: { success: false, error: { code, message: code } } } });

function listing(mode, entries) {
  return {
    path: '/home/ithadmin',
    home: '/home/ithadmin',
    parent: '/home',
    entries: entries || [
      { name: 'app.log', path: '/home/ithadmin/app.log', type: 'file', size: 2048, mtime: '2026-12-21T10:00:00.000Z' },
      { name: 'logs', path: '/home/ithadmin/logs', type: 'dir', size: 4096, mtime: '2026-12-21T10:00:00.000Z' },
    ],
    fileTransfer: { mode, maxBytes: 1000, chunkBytes: 4 },
  };
}

function workspace({ mode = 'FULL', state = 'live', authMethod = 'certificate', sessionId = 's1' } = {}) {
  return {
    activeTab: { id: 't1', kind: 'terminal', sessionId, state, username: 'ithadmin', host: 'dev-demos-02' },
    liveSessions: [
      { id: 's1', username: 'ithadmin', host: 'dev-demos-02', authMethod, fileTransfer: { mode, maxBytes: 1000, chunkBytes: 4 } },
    ],
  };
}

const renderPanel = (ws) => render(<FilesPanel workspace={ws} open onClose={() => {}} />);

beforeEach(() => {
  Object.values(svc).forEach((fn) => fn.mockReset());
  up.created.length = 0;
});

describe('FilesPanel', () => {
  it('shows "Files on user@host" and lists folders first', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    renderPanel(workspace());
    expect(await screen.findByText('app.log')).toBeInTheDocument();
    expect(screen.getByText('ithadmin@dev-demos-02')).toBeInTheDocument();
    const rows = screen.getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('logs');
    expect(rows[1]).toHaveTextContent('app.log');
    expect(svc.listFiles).toHaveBeenCalledWith('s1', undefined);
  });

  it('double-clicking a folder opens it', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    renderPanel(workspace());
    fireEvent.doubleClick(await screen.findByText('logs'));
    await waitFor(() => expect(svc.listFiles).toHaveBeenLastCalledWith('s1', '/home/ithadmin/logs'));
  });

  it('NONE mode: explains, never lists', async () => {
    renderPanel(workspace({ mode: 'NONE' }));
    expect(screen.getByText('File transfer is not enabled')).toBeInTheDocument();
    expect(svc.listFiles).not.toHaveBeenCalled();
  });

  it('FILE_TRANSFER_DISABLED from the server reads the same as NONE', async () => {
    svc.listFiles.mockRejectedValue(apiErr(403, 'FILE_TRANSFER_DISABLED'));
    renderPanel(workspace());
    expect(await screen.findByText('File transfer is not enabled')).toBeInTheDocument();
  });

  it('DOWNLOAD mode: upload and new folder disabled with the reason; no rename/delete', async () => {
    svc.listFiles.mockResolvedValue(listing('DOWNLOAD'));
    renderPanel(workspace({ mode: 'DOWNLOAD' }));
    await screen.findByText('app.log');
    expect(screen.getByLabelText('Upload files')).toBeDisabled();
    expect(screen.getByLabelText('New folder')).toBeDisabled();
    expect(screen.getByText(/Download only · Upload not granted on this access request/)).toBeInTheDocument();

    fireEvent.keyDown(screen.getByLabelText('Actions for app.log'), { key: 'Enter' });
    expect(await screen.findByText('Download')).toBeInTheDocument();
    expect(screen.queryByText('Rename')).not.toBeInTheDocument();
    expect(screen.queryByText('Delete')).not.toBeInTheDocument();
  });

  it('Quick Connect sessions say why upload is off', async () => {
    svc.listFiles.mockResolvedValue(listing('DOWNLOAD'));
    renderPanel(workspace({ mode: 'DOWNLOAD', authMethod: 'quick_connect' }));
    expect(await screen.findByText(/Upload is not allowed for Quick Connect sessions/)).toBeInTheDocument();
  });

  it('FULL mode: rename and delete are offered', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    renderPanel(workspace());
    await screen.findByText('app.log');
    expect(screen.getByLabelText('Upload files')).not.toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('Actions for app.log'), { key: 'Enter' });
    expect(await screen.findByText('Rename')).toBeInTheDocument();
    expect(screen.getByText('Delete')).toBeInTheDocument();
  });

  it('download asks for a ticket and hands the url to the browser', async () => {
    svc.listFiles.mockResolvedValue(listing('DOWNLOAD'));
    svc.createDownloadTicket.mockResolvedValue({ ticket: 't', url: '/api/file-download?t=abc', expiresAt: 'x' });
    const clicks = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click() {
      clicks.push(this.getAttribute('href'));
    });
    renderPanel(workspace({ mode: 'DOWNLOAD' }));
    fireEvent.doubleClick(await screen.findByText('app.log'));
    await waitFor(() => expect(clicks).toEqual(['/api/file-download?t=abc']));
    expect(svc.createDownloadTicket).toHaveBeenCalledWith('s1', { path: '/home/ithadmin/app.log', kind: 'file' });
    spy.mockRestore();
  });

  it('maps a download error code to a friendly message', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    svc.createDownloadTicket.mockRejectedValue(apiErr(429, 'TOO_MANY_TRANSFERS'));
    renderPanel(workspace());
    fireEvent.doubleClick(await screen.findByText('app.log'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Too many transfers are running/);
  });

  it('a listing error shows the mapped message and can be retried', async () => {
    svc.listFiles.mockRejectedValueOnce(apiErr(403, 'PERMISSION_DENIED')).mockResolvedValue(listing('FULL'));
    renderPanel(workspace());
    expect(await screen.findByText(/permission denied/i)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Try again'));
    expect(await screen.findByText('app.log')).toBeInTheDocument();
  });

  it('shows a clear state when the session has ended', () => {
    renderPanel(workspace({ state: 'ended' }));
    expect(screen.getByText('Session ended')).toBeInTheDocument();
    expect(svc.listFiles).not.toHaveBeenCalled();
  });

  it('SESSION_NOT_FOUND while listing is treated as an ended session', async () => {
    svc.listFiles.mockRejectedValue(apiErr(404, 'SESSION_NOT_FOUND'));
    renderPanel(workspace());
    expect(await screen.findByText('Session ended')).toBeInTheDocument();
  });

  it('upload row: progress, speed/ETA, pause, then overwrite prompt on 409', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    renderPanel(workspace());
    await screen.findByText('app.log');

    const file = new File(['hello world'], 'report.csv');
    fireEvent.change(screen.getByTestId('files-upload-input'), { target: { files: [file] } });
    await waitFor(() => expect(up.created).toHaveLength(1));
    const u = up.created[0];
    expect(u.opts).toMatchObject({ sessionId: 's1', path: '/home/ithadmin/report.csv', overwrite: false });

    act(() => u.emit('uploading', { bytesDone: 4, totalBytes: 11, speed: 2048, eta: 30, chunksDone: 1, chunkCount: 3 }));
    const row = screen.getByLabelText('Upload report.csv');
    expect(row).toHaveTextContent('2 KB/s');
    expect(row).toHaveTextContent('30 s left');

    fireEvent.click(within(row).getByLabelText('Pause'));
    expect(u.pause).toHaveBeenCalled();
    expect(within(row).getByLabelText('Resume')).toBeInTheDocument();

    await act(async () => {
      u.settle.reject(Object.assign(new Error('exists'), { code: 'ALREADY_EXISTS', status: 409 }));
    });
    expect(await within(row).findByText(/already exists. Replace it\?/)).toBeInTheDocument();
    fireEvent.click(within(row).getByText('Replace'));
    await waitFor(() => expect(up.created).toHaveLength(2));
    expect(up.created[1].opts.overwrite).toBe(true);
  });

  it('refuses files above maxBytes before uploading', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    renderPanel(workspace());
    await screen.findByText('app.log');
    const big = new File([new Uint8Array(2000)], 'big.iso');
    fireEvent.change(screen.getByTestId('files-upload-input'), { target: { files: [big] } });
    expect(await screen.findByRole('alert')).toHaveTextContent(/big.iso: larger than the 1000 B limit/);
    expect(up.created).toHaveLength(0);
  });

  it('dropping files in DOWNLOAD mode says upload is not granted', async () => {
    svc.listFiles.mockResolvedValue(listing('DOWNLOAD'));
    renderPanel(workspace({ mode: 'DOWNLOAD' }));
    await screen.findByText('app.log');
    const file = new File(['x'], 'a.txt');
    fireEvent.drop(screen.getByRole('complementary', { name: 'Files' }), {
      dataTransfer: { types: ['Files'], files: [file], items: [] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent(/Upload not granted on this access request/);
    expect(up.created).toHaveLength(0);
  });

  it('delete asks for confirmation and maps NOT_EMPTY', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    svc.deleteFile.mockRejectedValue(apiErr(409, 'NOT_EMPTY'));
    renderPanel(workspace());
    await screen.findByText('logs');
    fireEvent.keyDown(screen.getByLabelText('Actions for logs'), { key: 'Enter' });
    fireEvent.click(await screen.findByText('Delete'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('/home/ithadmin/logs');
    fireEvent.click(within(dialog).getByText('Delete'));
    await waitFor(() => expect(svc.deleteFile).toHaveBeenCalledWith('s1', '/home/ithadmin/logs'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/not empty/);
  });

  it('dropping a folder creates its folders, then uploads the files with their paths', async () => {
    svc.listFiles.mockResolvedValue(listing('FULL'));
    svc.makeDirectories.mockResolvedValue([]);
    renderPanel(workspace());
    await screen.findByText('app.log');
    const fileEntry = (name) => ({ name, isFile: true, isDirectory: false, file: (ok) => ok(new File(['x'], name)) });
    const dirEntry = (name, children) => {
      let done = false;
      return {
        name,
        isFile: false,
        isDirectory: true,
        createReader: () => ({
          readEntries: (ok) => {
            ok(done ? [] : children);
            done = true;
          },
        }),
      };
    };
    const site = dirEntry('site', [fileEntry('index.html'), dirEntry('css', [fileEntry('a.css')])]);
    fireEvent.drop(screen.getByRole('complementary', { name: 'Files' }), {
      dataTransfer: { types: ['Files'], files: [], items: [{ kind: 'file', webkitGetAsEntry: () => site }] },
    });
    await waitFor(() =>
      expect(svc.makeDirectories).toHaveBeenCalledWith('s1', ['/home/ithadmin/site', '/home/ithadmin/site/css'], { parents: true })
    );
    await waitFor(() => expect(up.created).toHaveLength(2));
    expect(up.created.map((u) => u.opts.path).sort()).toEqual(['/home/ithadmin/site/css/a.css', '/home/ithadmin/site/index.html']);
  });

  it('RDP tab: says file transfer is SSH only', () => {
    const ws = { activeTab: { id: 't', kind: 'terminal', protocol: 'RDP', state: 'live' }, liveSessions: [] };
    renderPanel(ws);
    expect(screen.getByText(/SSH sessions only/)).toBeInTheDocument();
  });
});
