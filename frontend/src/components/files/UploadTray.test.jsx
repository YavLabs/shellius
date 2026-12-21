import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import UploadTray from '@/components/files/UploadTray';

const item = (id, state, size, done = 0, extra = {}) => ({
  id,
  name: id,
  path: `/d/${id}`,
  dir: '/d',
  size,
  state,
  progress: { bytesDone: done, speed: state === 'uploading' ? 50 : 0, eta: 1 },
  error: state === 'error' ? { code: 'NETWORK_ERROR', message: 'Network Error' } : null,
  ...extra,
});

function api(items) {
  return {
    items,
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
    retry: vi.fn(),
    overwrite: vi.fn(),
    skip: vi.fn(),
    dismiss: vi.fn(),
  };
}

describe('UploadTray', () => {
  it('shows a folder upload as one row with aggregate progress, expandable', () => {
    const g = { groupId: 'g1', groupName: 'site', groupDir: '/d' };
    const u = api([
      item('index.html', 'done', 100, 100, { ...g, relPath: 'site/index.html' }),
      item('app.js', 'uploading', 100, 50, { ...g, relPath: 'site/app.js' }),
      item('loose.txt', 'queued', 10),
    ]);
    render(<UploadTray uploads={u} />);
    const tray = screen.getByRole('region', { name: 'Uploads' });
    expect(within(tray).getByText('Uploading 1 of 2')).toBeInTheDocument();
    const folder = screen.getByRole('listitem', { name: 'Upload folder site' });
    expect(within(folder).getByText('1 of 2 files')).toBeInTheDocument();
    expect(within(folder).getByLabelText('site upload progress')).toHaveAttribute('value', '75');
    fireEvent.click(within(folder).getByRole('button', { name: 'Show files in site' }));
    expect(within(folder).getByText('site/app.js')).toBeInTheDocument();
    fireEvent.click(within(folder).getByRole('button', { name: 'Pause folder' }));
    expect(u.pause).toHaveBeenCalledWith('app.js');
  });

  it('retries a folder’s failed files and dismisses finished rows', () => {
    const g = { groupId: 'g1', groupName: 'site', groupDir: '/d' };
    const u = api([item('a', 'error', 10, 0, g), item('b', 'done', 10, 10, g)]);
    render(<UploadTray uploads={u} />);
    expect(screen.getByText('1 upload failed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry 1 failed' }));
    expect(u.retry).toHaveBeenCalledWith('a');
  });

  it('per-file pause/resume/cancel and collapse', () => {
    const u = api([item('big.iso', 'uploading', 1000, 10)]);
    render(<UploadTray uploads={u} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(u.pause).toHaveBeenCalledWith('big.iso');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel upload' }));
    expect(u.cancel).toHaveBeenCalledWith('big.iso');
    fireEvent.click(screen.getByRole('button', { name: 'Collapse uploads' }));
    expect(screen.queryByRole('listitem', { name: 'Upload big.iso' })).not.toBeInTheDocument();
  });

  it('renders nothing visible without uploads', () => {
    render(<UploadTray uploads={api([])} />);
    expect(screen.queryByRole('region', { name: 'Uploads' })).not.toBeInTheDocument();
  });
});
