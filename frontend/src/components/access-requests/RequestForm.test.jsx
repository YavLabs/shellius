import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';

/**
 * "I need to upload files" on the access request form, driven by the
 * intent's `fileTransfer` (contract §3): shown for UPLOAD_ON_REQUEST, shown
 * ticked + locked for FULL, hidden otherwise; `fileUploadRequested` is sent
 * only when the option is on screen.
 */

const ar = vi.hoisted(() => ({ createAccessRequest: vi.fn(), getAccessIntent: vi.fn() }));
vi.mock('@/services/accessRequestService', () => ar);
vi.mock('@/services/serverService', () => ({
  listServers: vi.fn(async () => ({
    items: [{ id: 'srv1', hostname: 'dev-demos-02', displayName: 'dev-demos-02', environment: 'dev', authMode: 'credential' }],
  })),
}));
// A stable user object: the form resets itself whenever `user` changes identity.
const auth = vi.hoisted(() => ({ user: { id: 'u1', email: 'someone@example.test' } }));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => auth }));

const { default: RequestForm } = await import('@/components/access-requests/RequestForm');

async function renderWith(fileTransfer, extraIntent = {}) {
  ar.getAccessIntent.mockResolvedValue({ preferredPrincipal: 'ithadmin', protocol: 'SSH', fileTransfer, ...extraIntent });
  ar.createAccessRequest.mockResolvedValue({ id: 'ar1', status: 'PENDING' });
  render(<RequestForm open onClose={() => {}} onSuccess={() => {}} initialServerId="srv1" />);
  await waitFor(() => expect(ar.getAccessIntent).toHaveBeenCalledWith('srv1'));
  await screen.findByPlaceholderText(/Describe why you need access/);
}

async function submit() {
  fireEvent.change(screen.getByPlaceholderText(/Describe why you need access/), {
    target: { value: 'Need to copy the deploy bundle' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Submit Request' }));
  await waitFor(() => expect(ar.createAccessRequest).toHaveBeenCalled());
  return ar.createAccessRequest.mock.calls[0][0];
}

beforeEach(() => {
  ar.createAccessRequest.mockReset();
  ar.getAccessIntent.mockReset();
});

describe('RequestForm upload option', () => {
  it('DOWNLOAD_ONLY: shown disabled and unticked with the reason; nothing sent', async () => {
    await renderWith('DOWNLOAD_ONLY');
    const box = screen.getByRole('checkbox', { name: 'I need to upload files' });
    expect(box).toBeDisabled();
    expect(box).not.toBeChecked();
    expect(screen.getByText(/allows downloads only/)).toBeInTheDocument();
    const body = await submit();
    expect(body).not.toHaveProperty('fileUploadRequested');
  });

  it('DISABLED: shown disabled with the reason; nothing sent', async () => {
    await renderWith('DISABLED');
    expect(screen.getByRole('checkbox', { name: 'I need to upload files' })).toBeDisabled();
    expect(screen.getByText(/File transfer is turned off/)).toBeInTheDocument();
    const body = await submit();
    expect(body).not.toHaveProperty('fileUploadRequested');
  });

  it('UPLOAD_ON_REQUEST: unticked by default, sends what the user chose', async () => {
    await renderWith('UPLOAD_ON_REQUEST');
    const box = screen.getByRole('checkbox', { name: 'I need to upload files' });
    expect(box).not.toBeChecked();
    expect(box).not.toBeDisabled();
    fireEvent.click(box);
    expect(box).toBeChecked();
    const body = await submit();
    expect(body.fileUploadRequested).toBe(true);
  });

  it('UPLOAD_ON_REQUEST left unticked sends false', async () => {
    await renderWith('UPLOAD_ON_REQUEST');
    const body = await submit();
    expect(body.fileUploadRequested).toBe(false);
  });

  it('FULL: shown ticked and disabled, "Upload is allowed by policy"', async () => {
    await renderWith('FULL');
    const box = screen.getByRole('checkbox', { name: 'I need to upload files' });
    expect(box).toBeChecked();
    expect(box).toBeDisabled();
    expect(screen.getByText('Upload is allowed by policy.')).toBeInTheDocument();
    const body = await submit();
    expect(body.fileUploadRequested).toBe(true);
  });

  it('hidden for RDP requests', async () => {
    await renderWith('FULL', { protocol: 'RDP' });
    expect(screen.queryByText('I need to upload files')).not.toBeInTheDocument();
  });
});
