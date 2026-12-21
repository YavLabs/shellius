import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const svc = vi.hoisted(() => ({ getApprovalRequest: vi.fn(), submitApprovalDecision: vi.fn() }));
vi.mock('@/services/approvalService', () => svc);
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: false, user: null }) }));
vi.mock('@/components/auth/AuthShell', () => ({ default: ({ children }) => <div>{children}</div> }));

const { default: ApproveRequest } = await import('@/pages/ApproveRequest');

const summary = (extra = {}) => ({
  id: 'ar1',
  status: 'PENDING',
  reason: 'hotfix',
  requestedPrincipal: 'ubuntu',
  requestedDuration: 3600,
  requester: { name: 'Req', email: 'req@x.test' },
  server: { hostname: 'web-1', environment: 'dev' },
  approver: { name: 'App', email: 'app@x.test' },
  requiresSession: false,
  ...extra,
});

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/approve/tok123?intent=approve']}>
      <Routes>
        <Route path="/approve/:token" element={<ApproveRequest />} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  svc.getApprovalRequest.mockReset();
  svc.submitApprovalDecision.mockReset();
  svc.submitApprovalDecision.mockResolvedValue({ status: 'APPROVED' });
});

describe('ApproveRequest (token link) upload choice', () => {
  it('no upload requested: one Approve, which never asks for upload', async () => {
    svc.getApprovalRequest.mockResolvedValue(summary());
    renderPage();
    const approve = await screen.findByRole('button', { name: /^Approve$/ });
    expect(screen.queryByRole('button', { name: /Approve with upload/ })).not.toBeInTheDocument();
    fireEvent.click(approve);
    await waitFor(() =>
      expect(svc.submitApprovalDecision).toHaveBeenCalledWith('tok123', 'approve', undefined, { allowUpload: false })
    );
  });

  it('upload requested: two explicit buttons; without upload is the default-safe one', async () => {
    svc.getApprovalRequest.mockResolvedValue(summary({ fileUploadRequested: true }));
    renderPage();
    expect(await screen.findByText('Upload requested')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Approve$/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Approve without upload/ }));
    await waitFor(() =>
      expect(svc.submitApprovalDecision).toHaveBeenCalledWith('tok123', 'approve', undefined, { allowUpload: false })
    );
    expect(await screen.findByText('Request approved')).toBeInTheDocument();
  });

  it('"Approve with upload" sends allowUpload:true', async () => {
    svc.getApprovalRequest.mockResolvedValue(summary({ fileUploadRequested: true }));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Approve with upload/ }));
    await waitFor(() =>
      expect(svc.submitApprovalDecision).toHaveBeenCalledWith('tok123', 'approve', undefined, { allowUpload: true })
    );
    expect(await screen.findByText('Request approved with upload')).toBeInTheDocument();
  });
});
