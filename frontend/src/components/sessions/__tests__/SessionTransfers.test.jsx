import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import SessionTransfers from '@/components/sessions/SessionTransfers';

describe('SessionTransfers', () => {
  it('renders nothing without transfers', () => {
    const { container } = render(<SessionTransfers transfers={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('lists each transfer with action, path and size', () => {
    render(
      <SessionTransfers
        transfers={[
          { at: '2026-12-21T10:00:00.000Z', action: 'session.file.upload', path: '/home/a/app.tar.gz', size: 1536 },
          { at: '2026-12-21T10:05:00.000Z', action: 'download_zip', path: '/home/a/logs', size: null },
        ]}
      />
    );
    expect(screen.getByText('File transfers (2)')).toBeInTheDocument();
    expect(screen.getByText('Uploaded')).toBeInTheDocument();
    expect(screen.getByText('/home/a/app.tar.gz')).toBeInTheDocument();
    expect(screen.getByText('1.5 KB')).toBeInTheDocument();
    expect(screen.getByText('Downloaded as zip')).toBeInTheDocument();
  });
});
