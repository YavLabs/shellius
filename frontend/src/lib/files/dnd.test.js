import { describe, it, expect } from 'vitest';
import {
  INTERNAL_MIME,
  dragSource,
  moveTargetState,
  nextDragDepth,
  autoScrollDelta,
  springStep,
  dragPayload,
  dragLabel,
} from './dnd';

describe('dnd rules', () => {
  it('tells internal, desktop and other drags apart', () => {
    expect(dragSource([INTERNAL_MIME, 'text/plain'])).toBe('internal');
    expect(dragSource(['Files'])).toBe('external');
    expect(dragSource(['text/plain', 'text/html'])).toBeNull();
    expect(dragSource(undefined)).toBeNull();
  });

  it('refuses moving into itself, a child, or the same folder', () => {
    expect(moveTargetState(['/a/b'], '/a/b').enabled).toBe(false);
    expect(moveTargetState(['/a/b'], '/a/b/c').reason).toMatch(/into itself/);
    expect(moveTargetState(['/a/b', '/a/c'], '/a').reason).toMatch(/Already/);
    expect(moveTargetState(['/a/b'], '/a/bc').enabled).toBe(true);
    expect(moveTargetState(['/a/b'], '/').enabled).toBe(true);
    expect(moveTargetState([], '/').enabled).toBe(false);
  });

  it('enter/leave depth counter never flickers below zero', () => {
    let d = 0;
    d = nextDragDepth(d, 'dragenter'); // root
    d = nextDragDepth(d, 'dragenter'); // child
    d = nextDragDepth(d, 'dragleave'); // left root for child
    expect(d).toBe(1);
    d = nextDragDepth(d, 'dragleave');
    d = nextDragDepth(d, 'dragleave');
    expect(d).toBe(0);
    expect(nextDragDepth(5, 'drop')).toBe(0);
    expect(nextDragDepth(2, 'dragover')).toBe(2);
  });

  it('auto-scroll speed grows towards the edges', () => {
    const rect = { top: 100, bottom: 600 };
    expect(autoScrollDelta(350, rect)).toBe(0);
    expect(autoScrollDelta(101, rect)).toBeLessThan(0);
    expect(autoScrollDelta(599, rect)).toBeGreaterThan(0);
    expect(Math.abs(autoScrollDelta(100, rect))).toBeGreaterThan(Math.abs(autoScrollDelta(150, rect)));
    expect(autoScrollDelta(NaN, rect)).toBe(0);
  });

  it('spring-loading fires once after the delay on the same target', () => {
    let s = null;
    let r = springStep(s, '/a', 0);
    expect(r.fire).toBeNull();
    r = springStep(r.state, '/a', 500);
    expect(r.fire).toBeNull();
    r = springStep(r.state, '/a', 800);
    expect(r.fire).toBe('/a');
    r = springStep(r.state, '/a', 2000);
    expect(r.fire).toBeNull();
    r = springStep(r.state, '/b', 2100); // new target restarts
    expect(r.fire).toBeNull();
    r = springStep(r.state, null, 2200);
    expect(r.state.target).toBeNull();
  });

  it('the payload is a plain in-memory object', () => {
    const p = dragPayload({ sessionId: 's1', paths: ['/a'], sourceDir: '/' });
    expect(p).toEqual({ v: 1, sessionId: 's1', paths: ['/a'], sourceDir: '/' });
  });

  it('labels', () => {
    expect(dragLabel(['a.txt'])).toBe('a.txt');
    expect(dragLabel(['a', 'b', 'c'])).toBe('3 items');
  });

  it('no drag-out helpers are exported any more (no DownloadURL, no payload parsing)', async () => {
    const mod = await import('./dnd');
    expect(mod.downloadUrlValue).toBeUndefined();
    expect(mod.supportsDownloadUrl).toBeUndefined();
    expect(mod.parseDragPayload).toBeUndefined();
  });
});
