import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const svc = vi.hoisted(() => ({ getFileTransferSettings: vi.fn(), updateFileTransferSettings: vi.fn() }));
vi.mock('@/services/fileTransferService', () => svc);

const { default: FileTransferSettings, fromForm } = await import('@/components/settings/FileTransferSettings');

const MB = 1024 ** 2;
const GB = 1024 ** 3;

beforeEach(() => {
  svc.getFileTransferSettings.mockReset();
  svc.updateFileTransferSettings.mockReset();
});

describe('FileTransferSettings', () => {
  it('loads the settings, edits them and saves the whole object in bytes', async () => {
    svc.getFileTransferSettings.mockResolvedValue({
      enabled: true,
      maxBytes: 10 * GB,
      chunkBytes: 16 * MB,
      defaultMode: 'DOWNLOAD_ONLY',
      quickConnectMode: 'DOWNLOAD_ONLY',
      zipMaxFiles: 50000,
    });
    svc.updateFileTransferSettings.mockImplementation(async (s) => s);
    render(<FileTransferSettings />);
    const chunk = await screen.findByLabelText('Upload chunk size (MB)');
    expect(chunk).toHaveValue(16);
    expect(screen.getByLabelText('Max file size (GB)')).toHaveValue(10);

    fireEvent.change(chunk, { target: { value: '32' } });
    fireEvent.change(screen.getByLabelText('Max file size (GB)'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(svc.updateFileTransferSettings).toHaveBeenCalled());
    expect(svc.updateFileTransferSettings.mock.calls[0][0]).toEqual({
      enabled: true,
      maxBytes: 5 * GB,
      chunkBytes: 32 * MB,
      defaultMode: 'DOWNLOAD_ONLY',
      quickConnectMode: 'DOWNLOAD_ONLY',
      zipMaxFiles: 50000,
    });
    expect(await screen.findByText('File transfer settings saved.')).toBeInTheDocument();
  });

  it('falls back to the contract defaults when keys are missing', async () => {
    svc.getFileTransferSettings.mockResolvedValue({});
    render(<FileTransferSettings />);
    expect(await screen.findByLabelText('Upload chunk size (MB)')).toHaveValue(16);
    expect(screen.getByLabelText('Zip max files')).toHaveValue(50000);
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('refuses a chunk size outside 1–90 MB without calling the API', async () => {
    svc.getFileTransferSettings.mockResolvedValue({});
    render(<FileTransferSettings />);
    fireEvent.change(await screen.findByLabelText('Upload chunk size (MB)'), { target: { value: '95' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/1 to 90 MB/);
    expect(svc.updateFileTransferSettings).not.toHaveBeenCalled();
  });

  it('fromForm validates every number', () => {
    const ok = { enabled: true, maxGb: '1', chunkMb: '1', zipMaxFiles: '1', defaultMode: 'FULL', quickConnectMode: 'DISABLED' };
    expect(fromForm(ok).settings).toMatchObject({ maxBytes: GB, chunkBytes: MB, zipMaxFiles: 1 });
    expect(fromForm({ ...ok, maxGb: '0' }).error).toMatch(/Max file size/);
    expect(fromForm({ ...ok, chunkMb: '1.5' }).error).toMatch(/Chunk size/);
    expect(fromForm({ ...ok, zipMaxFiles: '0' }).error).toMatch(/Zip/);
  });
});
