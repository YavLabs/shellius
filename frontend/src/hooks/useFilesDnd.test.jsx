import { describe, expect, it, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useFilesDnd from './useFilesDnd';
import { INTERNAL_MIME } from '@/lib/files/dnd';

/** A DataTransfer stand-in that records what is set on it. */
function fakeDataTransfer(types = []) {
  const data = new Map();
  return {
    data,
    types,
    effectAllowed: 'all',
    dropEffect: 'none',
    setData: vi.fn((k, v) => data.set(k, v)),
    getData: vi.fn((k) => data.get(k) || ''),
    setDragImage: vi.fn(),
  };
}

function folderTarget(dir) {
  const el = document.createElement('div');
  el.setAttribute('data-drop-dir', dir);
  document.body.appendChild(el);
  return el;
}

const event = (dataTransfer, target) => ({ dataTransfer, target, preventDefault: vi.fn(), clientX: 0, clientY: 0 });

function setup(sessionId = 's1') {
  const onMoveDrop = vi.fn();
  const hook = renderHook((props) => useFilesDnd(props), {
    initialProps: { sessionId, currentDir: '/home/u', mode: 'FULL', authMethod: 'certificate', onMoveDrop, onAnnounce: vi.fn() },
  });
  return { hook, onMoveDrop };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('useFilesDnd (security review #2, findings 4 and 7)', () => {
  it('a drag puts no remote paths and no DownloadURL in the dataTransfer', () => {
    const { hook } = setup();
    const dt = fakeDataTransfer();
    act(() => {
      hook.result.current.startDrag(event(dt, document.body), [{ path: '/home/u/secret.txt', name: 'secret.txt', type: 'file' }]);
    });
    expect([...dt.data.keys()]).toEqual([INTERNAL_MIME]);
    expect(dt.data.get(INTERNAL_MIME)).not.toMatch(/secret|\/home/);
    expect(dt.setData).not.toHaveBeenCalledWith('text/plain', expect.anything());
    expect(dt.setData).not.toHaveBeenCalledWith('DownloadURL', expect.anything());
    act(() => hook.result.current.endDrag(event(dt, document.body)));
  });

  it('a drop of our MIME type with no in-memory drag (another window, a forged payload) moves nothing', () => {
    const { hook, onMoveDrop } = setup();
    const dt = fakeDataTransfer([INTERNAL_MIME]);
    dt.data.set(INTERNAL_MIME, JSON.stringify({ v: 1, sessionId: 's1', paths: ['/etc/passwd'], sourceDir: '/etc' }));
    act(() => hook.result.current.rootProps.onDrop(event(dt, folderTarget('/tmp'))));
    expect(onMoveDrop).not.toHaveBeenCalled();
  });

  it('a drag started on another server never moves on this one', () => {
    const a = setup('s1');
    const b = setup('s2');
    const dt = fakeDataTransfer([INTERNAL_MIME]);
    act(() => {
      a.hook.result.current.startDrag(event(dt, document.body), [{ path: '/home/u/a.txt', name: 'a.txt', type: 'file' }]);
    });
    act(() => b.hook.result.current.rootProps.onDrop(event(dt, folderTarget('/tmp'))));
    expect(b.onMoveDrop).not.toHaveBeenCalled();
  });

  it('a drag on this server moves, and says which session it came from', () => {
    const { hook, onMoveDrop } = setup('s1');
    const dt = fakeDataTransfer([INTERNAL_MIME]);
    act(() => {
      hook.result.current.startDrag(event(dt, document.body), [{ path: '/home/u/a.txt', name: 'a.txt', type: 'file' }]);
    });
    act(() => hook.result.current.rootProps.onDrop(event(dt, folderTarget('/home/u/sub'))));
    expect(onMoveDrop).toHaveBeenCalledWith(['/home/u/a.txt'], '/home/u/sub', 's1');
  });
});
