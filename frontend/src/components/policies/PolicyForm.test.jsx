import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

// Let the form's async option loaders (customers, servers, groups, roles) settle.
const settle = () => act(async () => {});

vi.mock('@/services/customerService', () => ({ listCustomers: vi.fn(async () => ({ items: [] })) }));
vi.mock('@/services/serverService', () => ({ listServers: vi.fn(async () => ({ items: [] })) }));
vi.mock('@/services/groupService', () => ({ listGroups: vi.fn(async () => ({ items: [] })) }));
vi.mock('@/services/roleService', () => ({ listRoles: vi.fn(async () => []) }));
vi.mock('@/components/policies/PolicyEvaluator', () => ({ default: () => null }));

const { default: PolicyForm, FileTransferField } = await import('@/components/policies/PolicyForm');

describe('File transfer select', () => {
  it('shows the current choice with its help text and changes it', async () => {
    const onChange = vi.fn();
    const { rerender } = render(<FileTransferField value="DOWNLOAD_ONLY" onChange={onChange} />);
    const trigger = screen.getByLabelText('File transfer');
    expect(trigger).toHaveTextContent('Download only');
    expect(screen.getByText(/Browse and download files/)).toBeInTheDocument();

    fireEvent.click(trigger);
    for (const label of ['Disabled', 'Upload on request', 'Full']) {
      expect(await screen.findByRole('button', { name: label })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Upload on request' }));
    expect(onChange).toHaveBeenCalledWith('UPLOAD_ON_REQUEST');

    rerender(<FileTransferField value="UPLOAD_ON_REQUEST" onChange={onChange} />);
    expect(screen.getByText(/only when the requester asks for it/)).toBeInTheDocument();
  });

  it('PolicyForm loads and saves the policy fileTransfer (default DOWNLOAD_ONLY)', async () => {
    const policy = {
      id: 'p1',
      name: 'Dev',
      effect: 'ALLOW',
      priority: 1,
      isActive: true,
      subjects: [{ subjectType: 'ROLE', subjectId: 'member', label: 'Member' }],
      allowedPrincipals: ['ubuntu'],
      maxSessionDuration: 3600,
      fileTransfer: 'FULL',
    };
    const onSubmit = vi.fn(async () => {});
    render(<PolicyForm open onClose={() => {}} onSubmit={onSubmit} policy={policy} />);
    await settle();
    expect(screen.getByLabelText('File transfer')).toHaveTextContent('Full');
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());
    expect(onSubmit.mock.calls[0][0].fileTransfer).toBe('FULL');
  });

  it('a policy without fileTransfer edits as Download only', async () => {
    render(
      <PolicyForm
        open
        onClose={() => {}}
        onSubmit={async () => {}}
        policy={{ id: 'p', name: 'Old', subjects: [], allowedPrincipals: [] }}
      />
    );
    await settle();
    expect(screen.getByLabelText('File transfer')).toHaveTextContent('Download only');
  });

  it('loads and saves the files-only switch', async () => {
    const policy = {
      id: 'p2',
      name: 'Files only',
      effect: 'ALLOW',
      priority: 1,
      isActive: true,
      subjects: [{ subjectType: 'ROLE', subjectId: 'member', label: 'Member' }],
      allowedPrincipals: ['ubuntu'],
      maxSessionDuration: 3600,
      filesOnly: true,
    };
    const onSubmit = vi.fn(async () => {});
    render(<PolicyForm open onClose={() => {}} onSubmit={onSubmit} policy={policy} />);
    await settle();
    const toggle = screen.getByRole('switch', { name: /Files only \(no shell\)/ });
    expect(toggle).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit.mock.calls[0][0].filesOnly).toBe(true);

    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][0].filesOnly).toBe(false);
  });
});
