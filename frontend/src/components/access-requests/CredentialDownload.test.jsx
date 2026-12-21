import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import CredentialDownload from './CredentialDownload';
import { getSshCredentials } from '@/services/accessRequestService';
import { createZip } from '@/utils/zip';

vi.mock('@/services/accessRequestService', () => ({
  getSshCredentials: vi.fn(),
  getRdpCredentials: vi.fn(),
}));

vi.mock('@/utils/zip', () => ({
  createZip: vi.fn(() => new Blob(['zip'])),
}));

const request = {
  id: 'ar-1',
  status: 'APPROVED',
  protocol: 'SSH',
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
};

function creds(overrides = {}) {
  return {
    privateKey: 'PRIVATE',
    certificate: 'CERT',
    hostname: 'web-01',
    address: '203.0.113.10',
    port: 2222,
    username: 'ubuntu',
    expiresAt: request.expiresAt,
    connectCommand:
      'ssh -i id_ed25519 -o CertificateFile=id_ed25519-cert.pub -o StrictHostKeyChecking=accept-new ubuntu@203.0.113.10 -p 2222',
    ...overrides,
  };
}

function renderIt(req = request) {
  return render(
    <MemoryRouter>
      <CredentialDownload request={req} />
    </MemoryRouter>
  );
}

async function download(c) {
  getSshCredentials.mockResolvedValueOnce({ data: c });
  fireEvent.click(screen.getByRole('button', { name: /download ssh key/i }));
  await screen.findByRole('heading', { name: 'Transfer files' });
}

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.URL.createObjectURL = vi.fn(() => 'blob:x');
  globalThis.URL.revokeObjectURL = vi.fn();
  // jsdom cannot follow the download link; the zip contents are asserted instead.
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

describe('CredentialDownload — Transfer files', () => {
  it('points at the Files panel before the key is downloaded', () => {
    renderIt();
    expect(screen.queryByRole('heading', { name: 'Transfer files' })).not.toBeInTheDocument();
    expect(screen.getByText(/Files panel in the web terminal/)).toBeInTheDocument();
  });

  it('shows copy-ready sftp and scp commands with -P after download', async () => {
    renderIt();
    await download(creds());
    const auth = '-i id_ed25519 -o CertificateFile=id_ed25519-cert.pub -o StrictHostKeyChecking=accept-new';
    expect(screen.getByText(`sftp ${auth} -P 2222 ubuntu@203.0.113.10`)).toBeInTheDocument();
    expect(screen.getByText(`scp ${auth} -P 2222 ubuntu@203.0.113.10:/path/to/file .`)).toBeInTheDocument();
    expect(screen.getByText(/stop working at/)).toBeInTheDocument();
    // Public address: no VPN note.
    expect(screen.queryByText(/over VPN/)).not.toBeInTheDocument();
  });

  it('has WinSCP steps and a plain FileZilla answer', async () => {
    renderIt();
    await download(creds());

    fireEvent.click(screen.getByRole('tab', { name: 'WinSCP' }));
    expect(screen.getByRole('tab', { name: 'WinSCP' })).toHaveAttribute('aria-selected', 'true');
    const panel = screen.getByRole('tabpanel');
    expect(panel).toHaveTextContent('New Site');
    expect(panel).toHaveTextContent('Advanced..., then open SSH > Authentication');
    expect(panel).toHaveTextContent('Private key file: choose id_ed25519');
    expect(panel).toHaveTextContent('Certificate to use with the private key: choose id_ed25519-cert.pub');
    expect(panel.querySelectorAll('li')).toHaveLength(7);

    fireEvent.click(screen.getByRole('tab', { name: 'FileZilla' }));
    expect(screen.getByRole('tabpanel')).toHaveTextContent('FileZilla does not support SSH certificates');
  });

  it('notes the VPN for a private address', async () => {
    renderIt();
    await download(creds({ address: '10.20.0.5' }));
    expect(screen.getByText(/over VPN/)).toHaveTextContent('Files panel');
  });

  it('puts the same instructions in README.txt and keeps the zip file names', async () => {
    renderIt();
    await download(creds({ address: '10.20.0.5' }));
    await waitFor(() => expect(createZip).toHaveBeenCalledTimes(1));
    const files = createZip.mock.calls[0][0];
    expect(files.map((f) => f.name)).toEqual(['id_ed25519', 'id_ed25519-cert.pub', 'README.txt', 'connect.sh']);
    const readme = files.find((f) => f.name === 'README.txt').data;
    expect(readme).toContain('Transfer files');
    expect(readme).toContain('sftp -i id_ed25519 -o CertificateFile=id_ed25519-cert.pub -o StrictHostKeyChecking=accept-new -P 2222 ubuntu@10.20.0.5');
    expect(readme).toContain('WinSCP (6.x)');
    expect(readme).toContain('FileZilla does not support SSH certificates');
    expect(readme).toContain('VPN');
    expect(readme).toContain('bash connect.sh');
  });

  it('shows nothing about file transfer for RDP', () => {
    renderIt({ ...request, protocol: 'RDP' });
    expect(screen.queryByText(/Files panel/)).not.toBeInTheDocument();
  });
});
