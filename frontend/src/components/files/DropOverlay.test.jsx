import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import DropOverlay from './DropOverlay';

const external = { active: true, source: 'external', dir: '/home/u', enabled: true, reason: null };

describe('DropOverlay', () => {
  it('the full-page overlay covers the panel edge to edge, so focus rings underneath cannot show at its sides', () => {
    render(<DropOverlay state={external} currentDir="/home/u" />);
    const overlay = screen.getByTestId('files-drop-overlay');
    // Backdrop: whole panel, own stacking context, the same translucent card.
    expect(overlay.className).toMatch(/\binset-0\b/);
    expect(overlay.className).not.toMatch(/\binset-2\b/);
    expect(overlay.className).toMatch(/\bisolate\b/);
    expect(overlay.className).toMatch(/bg-card\/90/);
    expect(overlay.className).toMatch(/pointer-events-none/);
    // The dashed box keeps its inset look inside it.
    const box = overlay.firstElementChild;
    expect(box.className).toMatch(/border-dashed/);
    expect(overlay.className).toMatch(/\bp-2\b/);
    expect(screen.getByText(/Drop to upload to/)).toBeInTheDocument();
  });

  it('nothing while idle', () => {
    const { container } = render(<DropOverlay state={{ active: false }} currentDir="/" />);
    expect(container).toBeEmptyDOMElement();
  });
});
