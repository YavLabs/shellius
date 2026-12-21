import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  INTERNAL_MIME,
  autoScrollDelta,
  dragLabel,
  dragPayload,
  dragSource,
  downloadUrlValue,
  moveTargetState,
  nextDragDepth,
  parseDragPayload,
  springStep,
  supportsDownloadUrl,
} from '@/lib/files/dnd';
import { dropState } from '@/lib/files/actions';
import { baseName } from '@/lib/fileTransfer';

/**
 * The internal drag in progress, if any. Module-level on purpose: during
 * dragover the browser hides dataTransfer data (only `types` is readable),
 * so drop targets look the payload up here. A drag that comes from another
 * window has the MIME type but no local payload and is refused.
 */
let activeDrag = null;
export const getActiveDrag = () => activeDrag;

const IDLE = { active: false, source: null, dir: null, kind: null, enabled: false, reason: null };

/** Off-screen element used as the drag image: icon-free pill with the count. */
function makeDragImage(text, count) {
  if (typeof document === 'undefined') return null;
  const el = document.createElement('div');
  el.className =
    'pointer-events-none fixed -left-[1000px] -top-[1000px] z-[100] flex items-center gap-2 rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs font-medium text-popover-foreground shadow-lg';
  const label = document.createElement('span');
  label.className = 'max-w-[220px] truncate';
  label.textContent = text;
  el.appendChild(label);
  if (count > 1) {
    const badge = document.createElement('span');
    badge.className = 'rounded-full bg-primary px-1.5 text-[10px] font-semibold leading-4 text-primary-foreground';
    badge.textContent = String(count);
    el.appendChild(badge);
  }
  document.body.appendChild(el);
  return el;
}

/**
 * useFilesDnd — every drag-and-drop interaction of the Files page, wired by
 * event delegation on one root element:
 *
 *   desktop → page   overlay "Drop to upload to <dir>"; a folder row/card or a
 *                    breadcrumb segment under the pointer becomes the target
 *   internal move    drag the selection onto a folder / breadcrumb / up-row
 *   spring-loading   hover a folder ~800 ms while dragging → it opens
 *   auto-scroll      near the scroller's top/bottom edge
 *   drag out         Chromium: one file → DownloadURL (if a ticket is cached)
 *
 * Drop targets are any element inside the root with `data-drop-dir="<path>"`
 * (and `data-drop-kind="folder"` for spring-loading). The highlight is
 * computed from dragover on the root, so crossing child elements never
 * flickers; the page-level overlay uses an enter/leave depth counter.
 * Disabled targets (download-only, moving into itself) still highlight, with
 * the reason, but never accept the drop.
 */
export default function useFilesDnd({
  sessionId,
  currentDir,
  mode,
  authMethod,
  scrollRef,
  onUploadDrop,
  onMoveDrop,
  onSpringOpen,
  onAnnounce,
  getDownloadUrl,
  onDragFinished,
  disabled = false,
}) {
  const [state, setStateRaw] = useState(IDLE);
  const current = useRef(IDLE);
  // dragover is a "continuous" event for React, so its updates would wait for
  // a scheduler task — and browsers can hold those back while a drag is in
  // progress. Commit target changes synchronously (only when they change).
  const setState = useCallback((next) => {
    const prev = current.current;
    if (
      prev.active === next.active &&
      prev.source === next.source &&
      prev.dir === next.dir &&
      prev.enabled === next.enabled &&
      prev.reason === next.reason
    ) {
      return;
    }
    current.current = next;
    flushSync(() => setStateRaw(next));
  }, []);
  const depth = useRef(0);
  const spring = useRef(null);
  const scrollDelta = useRef(0);
  const raf = useRef(0);
  const cb = useRef({});
  cb.current = { onUploadDrop, onMoveDrop, onSpringOpen, onAnnounce, getDownloadUrl, onDragFinished };

  const stopScroll = () => {
    scrollDelta.current = 0;
    if (raf.current) cancelAnimationFrame(raf.current);
    raf.current = 0;
  };

  const reset = useCallback(() => {
    depth.current = 0;
    spring.current = null;
    stopScroll();
    current.current = IDLE;
    setStateRaw(IDLE);
  }, []);

  useEffect(() => reset, [reset]);
  // Switching server/folder mid-drag (spring-load) keeps the drag but drops stale targets.
  useEffect(() => {
    spring.current = null;
  }, [currentDir, sessionId]);

  const runScroll = () => {
    const el = scrollRef?.current;
    if (!el || !scrollDelta.current) {
      raf.current = 0;
      return;
    }
    el.scrollTop += scrollDelta.current;
    raf.current = requestAnimationFrame(runScroll);
  };

  const evaluate = (e) => {
    const source = dragSource(e.dataTransfer?.types);
    if (!source) return null;
    const el = e.target?.closest?.('[data-drop-dir]');
    let dir = el?.getAttribute('data-drop-dir') || null;
    const kind = el?.getAttribute('data-drop-kind') || null;
    if (!dir && source === 'external') dir = currentDir;
    let verdict = dropState({ mode, authMethod, kind: source });
    if (verdict.enabled && source === 'internal') {
      const drag = activeDrag;
      if (!drag) verdict = { enabled: false, reason: 'Drag between windows is not supported.' };
      else if (drag.sessionId !== sessionId) verdict = { enabled: false, reason: 'Moving between servers is not supported.' };
      else if (!dir) verdict = { enabled: false, reason: null };
      else verdict = moveTargetState(drag.paths, dir);
    }
    return { source, dir, kind, ...verdict };
  };

  const onDragEnter = (e) => {
    if (disabled || !dragSource(e.dataTransfer?.types)) return;
    depth.current = nextDragDepth(depth.current, 'dragenter');
    e.preventDefault();
  };

  const onDragOver = (e) => {
    if (disabled) return;
    const v = evaluate(e);
    if (!v) return;
    // preventDefault = "this is a drop target". Refused targets skip it, so
    // the browser shows the no-drop cursor and never fires drop.
    if (v.enabled) {
      e.preventDefault();
      e.dataTransfer.dropEffect = v.source === 'internal' ? 'move' : 'copy';
    } else if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'none';
    }
    setState({ active: true, source: v.source, dir: v.dir, kind: v.kind, enabled: v.enabled, reason: v.reason });

    // Spring-loaded folders: open after hovering one long enough.
    const springTarget = v.kind === 'folder' && v.dir !== currentDir ? v.dir : null;
    const step = springStep(spring.current, springTarget, Date.now());
    spring.current = step.state;
    if (step.fire) cb.current.onSpringOpen?.(step.fire);

    // Auto-scroll near the scroller's edges.
    const scroller = scrollRef?.current;
    if (scroller) {
      const rect = scroller.getBoundingClientRect();
      const inside = e.clientX >= rect.left && e.clientX <= rect.right;
      scrollDelta.current = inside ? autoScrollDelta(e.clientY, rect) : 0;
      if (scrollDelta.current && !raf.current) raf.current = requestAnimationFrame(runScroll);
      if (!scrollDelta.current) stopScroll();
    }
  };

  const onDragLeave = (e) => {
    if (disabled || !dragSource(e.dataTransfer?.types)) return;
    depth.current = nextDragDepth(depth.current, 'dragleave');
    if (depth.current === 0) {
      spring.current = null;
      stopScroll();
      current.current = IDLE;
      setStateRaw(IDLE);
    }
  };

  const onDrop = (e) => {
    if (disabled) return;
    const v = evaluate(e);
    if (!v) return;
    e.preventDefault();
    const drag = activeDrag;
    reset();
    if (!v.enabled || !v.dir) {
      if (v.reason) cb.current.onAnnounce?.(v.reason);
      return;
    }
    if (v.source === 'external') {
      cb.current.onUploadDrop?.(v.dir, e.dataTransfer);
    } else {
      const payload = drag || parseDragPayload(e.dataTransfer.getData(INTERNAL_MIME));
      if (payload) cb.current.onMoveDrop?.(payload.paths, v.dir);
    }
  };

  /**
   * Row/card onDragStart. `entries` = what is dragged (the selection if the
   * dragged item is in it, else just that item — the caller decides).
   */
  const startDrag = useCallback(
    (e, entries) => {
      if (disabled || !entries?.length) {
        e.preventDefault();
        return;
      }
      const paths = entries.map((x) => x.path);
      activeDrag = dragPayload({ sessionId, paths, sourceDir: currentDir });
      const dt = e.dataTransfer;
      dt.effectAllowed = 'copyMove';
      dt.setData(INTERNAL_MIME, JSON.stringify(activeDrag));
      dt.setData('text/plain', paths.join('\n'));
      // Drag a single file out to the desktop (Chromium only, best effort).
      if (entries.length === 1 && entries[0].type === 'file' && supportsDownloadUrl()) {
        const url = cb.current.getDownloadUrl?.(entries[0].path);
        if (url) {
          try {
            dt.setData('DownloadURL', downloadUrlValue(entries[0].name, url));
          } catch {
            /* not supported: the internal move still works */
          }
        }
      }
      const label = dragLabel(entries.map((x) => x.name || baseName(x.path)));
      const img = makeDragImage(entries.length === 1 ? label : `Moving ${label}`, entries.length);
      if (img && dt.setDragImage) {
        dt.setDragImage(img, 14, 14);
        setTimeout(() => img.remove(), 0);
      }
      cb.current.onAnnounce?.(
        `Dragging ${label}. Drop on a folder to move${entries.length === 1 ? ' it' : ' them'}, or press Escape to cancel.`
      );
      // If the dragged row unmounts mid-drag (a spring-loaded folder opened),
      // its dragend never reaches React. The first pointer move after the
      // drag (none fire during one) cleans up instead.
      const afterDrag = () => {
        window.removeEventListener('pointermove', afterDrag, true);
        window.removeEventListener('mousemove', afterDrag, true);
        if (activeDrag) {
          activeDrag = null;
          endRef.current?.();
        }
      };
      setTimeout(() => {
        window.addEventListener('pointermove', afterDrag, true);
        window.addEventListener('mousemove', afterDrag, true);
      }, 0);
    },
    [disabled, sessionId, currentDir]
  );

  /** Row/card onDragEnd: Escape, a refused drop and a completed drop all land here. */
  const endDrag = useCallback(
    (e) => {
      const cancelled = e?.dataTransfer?.dropEffect === 'none';
      activeDrag = null;
      reset();
      if (cancelled) cb.current.onAnnounce?.('Drag cancelled.');
    },
    [reset]
  );

  const endRef = useRef(null);
  endRef.current = () => {
    reset();
    cb.current.onDragFinished?.();
  };

  const rootProps = { onDragEnter, onDragOver, onDragLeave, onDrop };
  return { state, rootProps, startDrag, endDrag, reset };
}
