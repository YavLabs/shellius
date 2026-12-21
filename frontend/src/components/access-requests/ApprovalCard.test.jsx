import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const ar = vi.hoisted(() => ({ reviewAccessRequest: vi.fn() }));
vi.mock('@/services/accessRequestService', () => ar);

const { default: ApprovalCard } = await import('@/components/access-requests/ApprovalCard');

const pending = (extra = {}) => ({ id: 'ar1', status: 'PENDING', requestedDuration: 3600, ...extra });

beforeEach(() => {
  ar.reviewAccessRequest.mockReset();
  ar.reviewAccessRequest.mockResolvedValue({ id: 'ar1', status: 'APPROVED' });
});

describe('ApprovalCard upload options', () => {
  it('no upload requested: plain Approve, no allowUpload sent', async () => {
    render(<ApprovalCard request={pending()} />);
    expect(screen.queryByText('Upload requested')).not.toBeInTheDocument();
    expect(screen.queryByText('Approve without upload')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Approve$/ }));
    await waitFor(() => expect(ar.reviewAccessRequest).toHaveBeenCalledWith('ar1', { decision: 'approve' }));
  });

  it('upload requested: badge, "Approve with upload" sends allowUpload:true explicitly', async () => {
    render(<ApprovalCard request={pending({ fileUploadRequested: true })} />);
    expect(screen.getByText('Upload requested')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Approve with upload/ }));
    await waitFor(() =>
      expect(ar.reviewAccessRequest).toHaveBeenCalledWith('ar1', { decision: 'approve', allowUpload: true })
    );
  });

  it('"Approve without upload" sends allowUpload:false', async () => {
    render(<ApprovalCard request={pending({ fileUploadRequested: true })} />);
    fireEvent.click(screen.getByRole('button', { name: /Approve without upload/ }));
    await waitFor(() =>
      expect(ar.reviewAccessRequest).toHaveBeenCalledWith('ar1', { decision: 'approve', allowUpload: false })
    );
  });
});
