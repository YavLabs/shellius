import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

/**
 * The Files page against mocked services. The backend for Files sessions,
 * batch mkdir, move, recursive delete and multi-path zip is built in a
 * separate workstream, so these tests pin the frontend to the contract in
 * docs/plans/2.2.0-files-page.md ("Contract additions").
 */

beforeAll(() => {
  // Radix menus measure their trigger; jsdom has no ResizeObserver / pointer capture.
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});

const ft = vi.hoisted(() => ({
  listFiles: vi.fn(),
  statFile: vi.fn(),
  makeDirectory: vi.fn(),
  makeDirectories: vi.fn(),
  renameFile: vi.fn(),
  deleteFile: vi.fn(),
  deleteFiles: vi.fn(),
  moveFiles: vi.fn(),
  createDownloadTicket: vi.fn(),
  createZipTicket: vi.fn(),
}));
vi.mock('@/services/fileTransferService', () => ft);

const fss = vi.hoisted(() => ({
  openFilesSession: vi.fn(),
  listFilesSessions: vi.fn(),
  keepAliveFilesSession: vi.fn(),
  closeFilesSession: vi.fn(),
}));
vi.mock('@/services/filesSessionService', () => fss);

const srv = vi.hoisted(() => ({ listServers: vi.fn() }));
vi.mock('@/services/serverService', () => srv);

const ar = vi.hoisted(() => ({
  getAccessIntent: vi.fn(),
  getAccessIntents: vi.fn(),
  createAccessRequest: vi.fn(),
}));
vi.mock('@/services/accessRequestService', () => ar);

const term = vi.hoisted(() => ({ getSessionRecovery: vi.fn() }));
vi.mock('@/services/terminalService', () => term);

const ws = vi.hoisted(() => ({ openTab: vi.fn() }));
vi.mock('@/context/TerminalWorkspaceContext', () => ({ useTerminalWorkspace: () => ws }));

const qc = vi.hoisted(() => ({ allowed: true, openQuickConnect: vi.fn() }));
vi.mock('@/context/QuickConnectContext', () => ({ useQuickConnect: () => qc }));

// Stable identity, like the real AuthContext (RequestForm re-inits on `user` change).
const auth = vi.hoisted(() => ({ user: { id: 'u1', name: 'Test', permissions: ['servers.view', 'access.request'] }, can: () => true }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => auth }));

const up = vi.hoisted(() => ({ created: [] }));
vi.mock('@/lib/chunkedUpload', () => ({
  createChunkedUpload: (opts) => {
    const fake = {
      opts,
      state: 'idle',
      start: vi.fn(() => new Promise(() => {})),
      pause: vi.fn(),
      resume: vi.fn(),
      cancel: vi.fn(),
      retry: vi.fn(() => new Promise(() => {})),
    };
    up.created.push(fake);
    return fake;
  },
}));

const { default: Files } = await import('@/pages/Files');
const { FilesUploadsProvider } = await import('@/context/FilesUploadsContext');
const { default: FilesUploadTray } = await import('@/components/files/FilesUploadTray');

const apiErr = (status, code) =>
  Object.assign(new Error(code), { response: { status, data: { success: false, error: { code, message: code } } } });

const SERVERS = [
  { id: 's1', displayName: 'dev-demos-02', hostname: 'dev-demos-02', environment: 'dev', provisionStatus: 'provisioned' },
  { id: 's2', displayName: 'demo-prod-01', hostname: 'demo-prod-01', environment: 'prod', provisionStatus: 'provisioned' },
  { id: 's3', displayName: 'thg-prod-01', hostname: 'thg-prod-01', environment: 'prod', provisionStatus: 'provisioned' },
  { id: 's4', displayName: 'staging-web', hostname: 'staging-web', environment: 'staging', provisionStatus: 'provisioned' },
  { id: 's5', displayName: 'win-01', hostname: 'win-01', protocol: 'rdp' },
];
const INTENTS = {
  s1: { hasActiveAccess: true, activeRequestId: 'r1' },
  s2: { hasActiveAccess: true, activeRequestId: 'r2' },
  s3: { hasPendingRequest: true, pendingRequestId: 'r3' },
  s5: { hasActiveAccess: true, protocol: 'RDP' },
};

const HOME = '/home/ithadmin';
const entries = () => [
  { name: 'logs', path: `${HOME}/logs`, type: 'dir', size: 4096, mtime: '2026-12-21T10:00:00Z', mode: '0755' },
  { name: 'app', path: `${HOME}/app`, type: 'dir', size: 4096, mtime: '2026-12-21T10:00:00Z', mode: '0755' },
  { name: 'notes.md', path: `${HOME}/notes.md`, type: 'file', size: 100, mtime: '2026-12-21T10:00:00Z', mode: '0644' },
  { name: 'release.tar.gz', path: `${HOME}/release.tar.gz`, type: 'file', size: 4000, mtime: '2026-12-21T10:00:00Z', mode: '0644' },
];
const listing = (mode = 'FULL', path = HOME) => ({
  path,
  home: HOME,
  parent: path === '/' ? null : path.replace(/\/[^/]+$/, '') || '/',
  entries: path === HOME ? entries() : [],
  fileTransfer: { mode, maxBytes: 1_000_000, chunkBytes: 4 },
});
const session = (over = {}) => ({
  id: 'fs1',
  kind: 'files',
  accessType: 'FILES_ONLY',
  authMethod: 'certificate',
  accessRequestId: 'r1',
  server: { id: 's1', displayName: 'dev-demos-02', hostname: 'dev-demos-02', environment: 'dev' },
  host: '10.0.0.2',
  username: 'ithadmin',
  endsAt: new Date(Date.now() + 3600e3).toISOString(),
  fileTransfer: { mode: 'FULL', maxBytes: 1_000_000, chunkBytes: 4 },
  ...over,
});

function setup({ sessions = [session()], mode = 'FULL' } = {}) {
  srv.listServers.mockResolvedValue({ items: SERVERS });
  ar.getAccessIntents.mockResolvedValue(INTENTS);
  ar.getAccessIntent.mockImplementation(async (id) => ({ ...(INTENTS[id] || {}), protocol: 'SSH', fileTransfer: 'UPLOAD_ON_REQUEST' }));
  fss.listFilesSessions.mockResolvedValue(sessions);
  fss.keepAliveFilesSession.mockResolvedValue({ endsAt: null, idleEndsAt: null });
  ft.listFiles.mockImplementation(async (_id, path) => listing(mode, path || HOME));
  return render(
    <MemoryRouter initialEntries={['/files']}>
      <FilesUploadsProvider>
        <Files />
        <FilesUploadTray />
      </FilesUploadsProvider>
    </MemoryRouter>
  );
}

/** A minimal DataTransfer for jsdom drag events. */
function dataTransfer({ types = [], files = [], items } = {}) {
  const store = {};
  return {
    types,
    files,
    items: items || files.map((f) => ({ kind: 'file', getAsFile: () => f, webkitGetAsEntry: () => null })),
    dropEffect: 'none',
    effectAllowed: 'all',
    setData(type, v) {
      store[type] = v;
      if (!this.types.includes(type)) this.types.push(type);
    },
    getData: (type) => store[type] || '',
    setDragImage: vi.fn(),
  };
}

const row = (name) => screen.getByRole('row', { name: new RegExp(`^${name.replace('.', '\\.')}`) });

beforeEach(() => {
  vi.clearAllMocks();
  up.created.length = 0;
  localStorage.clear();
});

describe('Files page — rail', () => {
  it('sorts servers into Connected / Available / Pending / Other and leaves RDP out', async () => {
    setup();
    const connected = await screen.findByRole('region', { name: 'Connected' });
    expect(within(connected).getByText('dev-demos-02')).toBeInTheDocument();
    const available = await screen.findByRole('region', { name: 'Available' });
    expect(within(available).getByText('demo-prod-01')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Pending' })).getByText('thg-prod-01')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Other servers' })).getByText('staging-web')).toBeInTheDocument();
    expect(screen.queryByText('win-01')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Quick Connect' })).toBeInTheDocument();
  });

  it('opens a Files session for an available server with its access request', async () => {
    setup({ sessions: [] });
    fss.openFilesSession.mockResolvedValue(session({ id: 'fs2', accessRequestId: 'r2', server: { id: 's2', displayName: 'demo-prod-01' } }));
    fireEvent.click(await screen.findByRole('button', { name: 'Open files on demo-prod-01' }));
    await waitFor(() => expect(fss.openFilesSession).toHaveBeenCalledWith({ requestId: 'r2' }));
    await waitFor(() => expect(ft.listFiles).toHaveBeenCalledWith('fs2', undefined));
    expect(await screen.findByRole('grid', { name: 'Files' })).toBeInTheDocument();
  });

  it('a server without SFTP (502 SFTP_UNAVAILABLE) says so clearly', async () => {
    setup({ sessions: [] });
    fss.openFilesSession.mockRejectedValue(apiErr(502, 'SFTP_UNAVAILABLE'));
    fireEvent.click(await screen.findByRole('button', { name: 'Open files on demo-prod-01' }));
    expect(await screen.findByText(/does not offer SFTP/)).toBeInTheDocument();
  });

  it('requests access from the page with "Files only" selected by default', async () => {
    setup({ sessions: [] });
    ar.createAccessRequest.mockResolvedValue({ id: 'r9', status: 'PENDING' });
    fireEvent.click(await screen.findByRole('button', { name: 'Request access to staging-web' }));
    const filesOnly = await screen.findByRole('radio', { name: /Files only \(no shell\)/ });
    await waitFor(() => expect(filesOnly).toBeChecked());
    expect(screen.getByText('I need to upload files')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/Describe why/), { target: { value: 'Need to copy the logs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Submit Request' }));
    await waitFor(() => expect(ar.createAccessRequest).toHaveBeenCalled());
    expect(ar.createAccessRequest.mock.calls[0][0]).toMatchObject({ serverId: 's4', accessType: 'FILES_ONLY', protocol: 'SSH', fileUploadRequested: false });
    expect(await screen.findByText(/opens here once it is approved/)).toBeInTheDocument();
  });

  it('locks the access type when the policy forces files only', async () => {
    setup({ sessions: [] });
    ar.getAccessIntent.mockResolvedValue({ protocol: 'SSH', filesOnlyForced: true });
    fireEvent.click(await screen.findByRole('button', { name: 'Request access to staging-web' }));
    await screen.findByText('The policy for this server allows files-only access.');
    expect(screen.getByRole('radio', { name: /Shell and files/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /Files only/ })).toBeChecked();
  });
});

describe('Files page — header and modes', () => {
  it('shows mode, Files only and time left; no "Open in terminal" for files-only access', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    expect(screen.getByText('Upload and download')).toBeInTheDocument();
    expect(screen.getByText('Files only')).toBeInTheDocument();
    expect(screen.getByText(/min left|h left/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open in terminal' })).not.toBeInTheDocument();
  });

  it('offers "Open in terminal" for shell access and opens a terminal tab', async () => {
    setup({ sessions: [session({ accessType: 'SHELL' })] });
    fireEvent.click(await screen.findByRole('button', { name: 'Open in terminal' }));
    expect(ws.openTab).toHaveBeenCalledWith({ requestId: 'r1' }, expect.objectContaining({ accessRequestId: 'r1' }));
  });

  it('download-only: change actions are disabled with the reason', async () => {
    setup({ sessions: [session({ fileTransfer: { mode: 'DOWNLOAD' } })], mode: 'DOWNLOAD' });
    await screen.findByRole('grid', { name: 'Files' });
    expect(screen.getByText('Download only')).toBeInTheDocument();
    fireEvent.click(row('notes.md'));
    const bar = screen.getByRole('toolbar', { name: '1 selected' });
    expect(within(bar).getByRole('button', { name: /Download/ })).toBeEnabled();
    expect(within(bar).getByRole('button', { name: /Delete/ })).toBeDisabled();
    expect(within(bar).getByRole('button', { name: /Rename/ })).toBeDisabled();
  });

  it('mode NONE explains why instead of listing', async () => {
    setup({ sessions: [session({ fileTransfer: { mode: 'NONE' } })], mode: 'NONE' });
    expect(await screen.findByText('File transfer is not enabled')).toBeInTheDocument();
  });

  it('a session that ended shows the reason and Reconnect', async () => {
    setup();
    ft.listFiles.mockRejectedValue(apiErr(404, 'SESSION_NOT_FOUND'));
    term.getSessionRecovery.mockResolvedValue({ endReason: 'idle' });
    expect(await screen.findByText('Disconnected after inactivity')).toBeInTheDocument();
    fss.openFilesSession.mockResolvedValue(session({ id: 'fs9' }));
    ft.listFiles.mockImplementation(async (_id, path) => listing('FULL', path || HOME));
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(fss.openFilesSession).toHaveBeenCalledWith({ requestId: 'r1' }));
  });

  it('permission denied on a folder has its own state', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    ft.listFiles.mockRejectedValueOnce(apiErr(403, 'SFTP_PERMISSION_DENIED'));
    fireEvent.doubleClick(row('logs'));
    // The folder on screen stays; a banner says why the other one did not open.
    expect(await screen.findByRole('alert')).toHaveTextContent(/Permission denied/);
    expect(row('notes.md')).toBeInTheDocument();
  });
});

describe('Files page — selection, keyboard and actions', () => {
  it('click, Ctrl-click, Shift-range and select-all', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    fireEvent.click(row('logs'));
    expect(row('logs')).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(row('notes.md'), { ctrlKey: true });
    expect(screen.getByRole('toolbar', { name: '2 selected' })).toBeInTheDocument();
    fireEvent.click(row('release.tar.gz'), { shiftKey: true });
    expect(screen.getByRole('toolbar', { name: '2 selected' })).toBeInTheDocument(); // notes..release
    fireEvent.keyDown(row('logs'), { key: 'a', ctrlKey: true });
    expect(screen.getByRole('toolbar', { name: '4 selected' })).toBeInTheDocument();
    fireEvent.keyDown(row('logs'), { key: 'Escape' });
    expect(screen.queryByRole('toolbar', { name: /selected/ })).not.toBeInTheDocument();
  });

  it('Enter opens a folder, Backspace goes up', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    fireEvent.click(row('logs'));
    fireEvent.keyDown(row('logs'), { key: 'Enter' });
    await waitFor(() => expect(ft.listFiles).toHaveBeenCalledWith('fs1', `${HOME}/logs`));
    await screen.findByText('This folder is empty');
    fireEvent.keyDown(screen.getByRole('region', { name: /Files on/ }), { key: 'Backspace' });
    await waitFor(() => expect(ft.listFiles).toHaveBeenLastCalledWith('fs1', HOME));
  });

  it('downloads several items as one zip', async () => {
    setup();
    ft.createZipTicket.mockResolvedValue({ url: '/api/file-download?t=z' });
    await screen.findByRole('grid', { name: 'Files' });
    fireEvent.click(row('logs'));
    fireEvent.click(row('notes.md'), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Download as zip' }));
    await waitFor(() => expect(ft.createZipTicket).toHaveBeenCalledWith('fs1', [`${HOME}/logs`, `${HOME}/notes.md`]));
  });

  it('Delete key confirms, then deletes recursively when a folder is included', async () => {
    setup();
    ft.deleteFiles.mockResolvedValue({ deleted: [`${HOME}/logs`], failed: [] });
    await screen.findByRole('grid', { name: 'Files' });
    fireEvent.click(row('logs'));
    fireEvent.keyDown(row('logs'), { key: 'Delete' });
    expect(await screen.findByText(/Folders are deleted with everything inside them/)).toBeInTheDocument();
    // The dialog's confirm button is the last "Delete" (the selection bar has one too).
    fireEvent.click(screen.getAllByRole('button', { name: 'Delete' }).at(-1));
    await waitFor(() => expect(ft.deleteFiles).toHaveBeenCalledWith('fs1', { paths: [`${HOME}/logs`], recursive: true }));
  });

  it('right-click menu acts on the clicked item (Rename)', async () => {
    setup();
    ft.renameFile.mockResolvedValue({});
    await screen.findByRole('grid', { name: 'Files' });
    fireEvent.contextMenu(row('notes.md'));
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /Download/ })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Rename/ }));
    const input = await screen.findByLabelText('New name');
    fireEvent.change(input, { target: { value: 'readme.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    await waitFor(() => expect(ft.renameFile).toHaveBeenCalledWith('fs1', { from: `${HOME}/notes.md`, to: `${HOME}/readme.md` }));
  });

  it('right-click on empty space offers folder actions; disabled in download-only', async () => {
    setup({ sessions: [session({ fileTransfer: { mode: 'DOWNLOAD' } })], mode: 'DOWNLOAD' });
    const grid = await screen.findByRole('grid', { name: 'Files' });
    fireEvent.contextMenu(grid.parentElement);
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /New folder/ })).toHaveAttribute('data-disabled');
    expect(within(menu).getByRole('menuitem', { name: /Refresh/ })).not.toHaveAttribute('data-disabled');
    expect(within(menu).getByText(/Download only/)).toBeInTheDocument();
  });
});

describe('Files page — drag and drop', () => {
  it('drags the selection onto a folder → move, with Undo', async () => {
    setup();
    ft.moveFiles.mockResolvedValue({ moved: [`${HOME}/notes.md`], failed: [] });
    await screen.findByRole('grid', { name: 'Files' });
    const dt = dataTransfer();
    fireEvent.dragStart(row('notes.md'), { dataTransfer: dt });
    expect(dt.types).toContain('application/x-shellius-files+json');
    const target = row('logs');
    fireEvent.dragEnter(target, { dataTransfer: dt });
    fireEvent.dragOver(target, { dataTransfer: dt });
    expect(await screen.findByText('Move to logs')).toBeInTheDocument();
    fireEvent.drop(target, { dataTransfer: dt });
    fireEvent.dragEnd(row('notes.md'), { dataTransfer: dt });
    await waitFor(() => expect(ft.moveFiles).toHaveBeenCalledWith('fs1', { paths: [`${HOME}/notes.md`], to: `${HOME}/logs` }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(ft.moveFiles).toHaveBeenLastCalledWith('fs1', { paths: [`${HOME}/logs/notes.md`], to: HOME }));
  });

  it('refuses dropping a folder into itself', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    const dt = dataTransfer();
    fireEvent.dragStart(row('logs'), { dataTransfer: dt });
    fireEvent.dragOver(row('logs'), { dataTransfer: dt });
    expect(await screen.findByText('A folder cannot be moved into itself.')).toBeInTheDocument();
    fireEvent.drop(row('logs'), { dataTransfer: dt });
    expect(ft.moveFiles).not.toHaveBeenCalled();
    fireEvent.dragEnd(row('logs'), { dataTransfer: dt });
  });

  it('desktop files dropped on the page upload to the current folder', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    const file = new File(['hello'], 'hello.txt');
    const dt = dataTransfer({ types: ['Files'], files: [file] });
    const region = screen.getByRole('region', { name: /Files on/ });
    fireEvent.dragEnter(region, { dataTransfer: dt });
    fireEvent.dragOver(region, { dataTransfer: dt });
    expect(screen.getByText(/Drop to upload to/)).toBeInTheDocument();
    fireEvent.drop(region, { dataTransfer: dt });
    await waitFor(() => expect(up.created.length).toBe(1));
    expect(up.created[0].opts).toMatchObject({ sessionId: 'fs1', path: `${HOME}/hello.txt`, overwrite: false });
    expect(await screen.findByRole('region', { name: 'Uploads' })).toBeInTheDocument();
  });

  it('dropping a file that exists asks Replace / Skip / Keep both', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    const dt = dataTransfer({ types: ['Files'], files: [new File(['x'], 'notes.md')] });
    const region = screen.getByRole('region', { name: /Files on/ });
    fireEvent.dragOver(region, { dataTransfer: dt });
    fireEvent.drop(region, { dataTransfer: dt });
    expect(await screen.findByText('File already exists')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep both' }));
    await waitFor(() => expect(up.created.length).toBe(1));
    expect(up.created[0].opts.path).toBe(`${HOME}/notes (1).md`);
  });

  it('download-only: desktop drops are refused with the reason', async () => {
    setup({ sessions: [session({ fileTransfer: { mode: 'DOWNLOAD' } })], mode: 'DOWNLOAD' });
    await screen.findByRole('grid', { name: 'Files' });
    const dt = dataTransfer({ types: ['Files'], files: [new File(['x'], 'a.txt')] });
    const region = screen.getByRole('region', { name: /Files on/ });
    fireEvent.dragEnter(region, { dataTransfer: dt });
    fireEvent.dragOver(region, { dataTransfer: dt });
    expect(screen.getByText(/^Uploading is not allowed/)).toBeInTheDocument();
    fireEvent.drop(region, { dataTransfer: dt });
    await act(async () => {});
    expect(up.created.length).toBe(0);
  });

  it('ignores drags that are neither files nor ours (text selection)', async () => {
    setup();
    await screen.findByRole('grid', { name: 'Files' });
    const dt = dataTransfer({ types: ['text/plain'] });
    const region = screen.getByRole('region', { name: /Files on/ });
    fireEvent.dragEnter(region, { dataTransfer: dt });
    fireEvent.dragOver(region, { dataTransfer: dt });
    expect(screen.queryByText(/Drop to upload/)).not.toBeInTheDocument();
  });
});

describe('Files page — Move to… dialog (keyboard alternative)', () => {
  it('moves the selection to a picked folder', async () => {
    setup();
    ft.moveFiles.mockResolvedValue({ moved: [`${HOME}/notes.md`], failed: [] });
    await screen.findByRole('grid', { name: 'Files' });
    fireEvent.click(row('notes.md'));
    fireEvent.click(screen.getByRole('button', { name: 'Move to…' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: /^Open app$|app/ }));
    await waitFor(() => expect(ft.listFiles).toHaveBeenCalledWith('fs1', `${HOME}/app`));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Move here' }));
    await waitFor(() => expect(ft.moveFiles).toHaveBeenCalledWith('fs1', { paths: [`${HOME}/notes.md`], to: `${HOME}/app` }));
  });
});
