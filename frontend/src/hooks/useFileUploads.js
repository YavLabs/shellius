import { useCallback, useEffect, useRef, useState } from 'react';
import { createChunkedUpload } from '@/lib/chunkedUpload';
import { joinPath } from '@/lib/fileTransfer';

/**
 * useFileUploads — the Files panel's upload queue.
 *
 * Each dropped / picked file becomes one item with its own chunked uploader
 * (lib/chunkedUpload.js). At most `maxActive` uploads run at once: the backend
 * allows 3 concurrent transfers per session (uploads + downloads), so two
 * uploads leave room for a download instead of piling up 429s.
 *
 * Item states: queued → starting → uploading ⇄ paused → completing → done,
 * or error / cancelled, or `conflict` (409 ALREADY_EXISTS: the row asks
 * whether to replace the file; replace re-queues it with overwrite:true).
 */
let seq = 0;
const nextId = () => `up_${Date.now().toString(36)}_${(seq += 1)}`;
export const nextGroupId = () => `grp_${Date.now().toString(36)}_${(seq += 1)}`;

export const ACTIVE_STATES = new Set(['starting', 'uploading', 'completing']);
export const FINISHED_STATES = new Set(['done', 'cancelled']);

export default function useFileUploads({ maxActive = 2, createUploader = createChunkedUpload, onComplete } = {}) {
  const [items, setItems] = useState([]);
  const uploaders = useRef(new Map());
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;

  const patch = useCallback((id, changes) => {
    setItems((prev) => prev.map((it) => (it.id === id ? { ...it, ...changes } : it)));
  }, []);

  const startItem = useCallback(
    (item) => {
      const uploader = createUploader({
        sessionId: item.sessionId,
        file: item.file,
        path: item.path,
        overwrite: item.overwrite,
        onProgress: (progress) => patch(item.id, { progress }),
        onStateChange: (state) => patch(item.id, { state }),
      });
      uploaders.current.set(item.id, uploader);
      patch(item.id, { state: 'starting', error: null });
      const settle = (promise) =>
        promise.then(
          (res) => {
            if (res?.status === 'done') {
              patch(item.id, { state: 'done', entry: res.entry, manifestSha256: res.manifestSha256 });
              onCompleteRef.current?.(item, res);
            }
          },
          (error) => {
            patch(item.id, { state: error?.code === 'ALREADY_EXISTS' ? 'conflict' : 'error', error });
          }
        );
      uploader.__settle = settle;
      settle(uploader.start());
    },
    [createUploader, patch]
  );

  // Scheduler: start queued items while there is room.
  useEffect(() => {
    const active = items.filter((it) => ACTIVE_STATES.has(it.state)).length;
    let room = maxActive - active;
    for (const it of items) {
      if (room <= 0) break;
      if (it.state === 'queued' && !uploaders.current.has(it.id)) {
        startItem(it);
        room -= 1;
      }
    }
  }, [items, maxActive, startItem]);

  // Leaving the page (unmount) stops everything: nothing would be left to
  // drive the chunks, and the server deletes the part files.
  useEffect(() => {
    const map = uploaders.current;
    return () => {
      for (const up of map.values()) up.cancel();
      map.clear();
    };
  }, []);

  const add = useCallback((sessionId, dir, files) => {
    const list = Array.from(files || []);
    if (list.length === 0) return;
    setItems((prev) => [
      ...prev,
      ...list.map((file) => ({
        id: nextId(),
        sessionId,
        dir,
        name: file.name,
        path: joinPath(dir, file.name),
        size: file.size,
        file,
        overwrite: false,
        state: 'queued',
        progress: null,
        error: null,
      })),
    ]);
  }, []);

  /**
   * Queue uploads with explicit target paths (folder uploads, conflict
   * answers). `group` = { groupId, groupName, groupDir } makes the tray show
   * them as one folder item with aggregate progress.
   *   uploads [{ file, path, dir, name, overwrite? }]
   */
  const addMany = useCallback((sessionId, uploads, group = null) => {
    const list = Array.from(uploads || []);
    if (list.length === 0) return [];
    const created = list.map((u) => ({
      id: nextId(),
      sessionId,
      dir: u.dir,
      name: u.name || u.file.name,
      path: u.path,
      relPath: u.relPath || null,
      size: u.file.size,
      file: u.file,
      overwrite: !!u.overwrite,
      state: 'queued',
      progress: null,
      error: null,
      ...(group ? { groupId: group.groupId, groupName: group.groupName, groupDir: group.groupDir } : {}),
    }));
    setItems((prev) => [...prev, ...created]);
    return created.map((c) => c.id);
  }, []);

  const pause = useCallback((id) => uploaders.current.get(id)?.pause(), []);
  const resume = useCallback((id) => uploaders.current.get(id)?.resume(), []);

  const retry = useCallback((id) => {
    const up = uploaders.current.get(id);
    if (up?.state === 'error') {
      patch(id, { error: null });
      up.__settle(up.retry());
    } else {
      uploaders.current.delete(id);
      patch(id, { state: 'queued', error: null });
    }
  }, [patch]);

  const cancel = useCallback((id) => {
    uploaders.current.get(id)?.cancel();
    patch(id, { state: 'cancelled' });
  }, [patch]);

  /** 409 ALREADY_EXISTS → user chose "Replace". */
  const overwrite = useCallback((id) => {
    uploaders.current.delete(id);
    patch(id, { overwrite: true, state: 'queued', error: null, progress: null });
  }, [patch]);

  /** 409 ALREADY_EXISTS → user chose "Skip": nothing is sent, the row says so. */
  const skip = useCallback((id) => {
    uploaders.current.delete(id);
    patch(id, { state: 'cancelled', skipped: true, error: null });
  }, [patch]);

  /** 409 ALREADY_EXISTS → user chose "Keep both": upload under a new name. */
  const rename = useCallback((id, { path, name }) => {
    uploaders.current.delete(id);
    patch(id, { path, name, overwrite: false, state: 'queued', error: null, progress: null });
  }, [patch]);

  const dismiss = useCallback((id) => {
    const up = uploaders.current.get(id);
    if (up && !FINISHED_STATES.has(up.state) && up.state !== 'error') up.cancel();
    uploaders.current.delete(id);
    setItems((prev) => prev.filter((it) => it.id !== id));
  }, []);

  const clearFinished = useCallback(() => {
    setItems((prev) =>
      prev.filter((it) => {
        const finished = FINISHED_STATES.has(it.state);
        if (finished) uploaders.current.delete(it.id);
        return !finished;
      })
    );
  }, []);

  /** The session ended: stop its uploads (the server drops them anyway). */
  const stopSession = useCallback((sessionId) => {
    setItems((prev) => {
      // No-op (same array) when nothing belongs to that session: callers may
      // repeat this, and a fresh array would re-render every consumer.
      if (!prev.some((it) => it.sessionId === sessionId && !FINISHED_STATES.has(it.state))) return prev;
      return prev.map((it) => {
        if (it.sessionId !== sessionId || FINISHED_STATES.has(it.state)) return it;
        uploaders.current.get(it.id)?.cancel();
        uploaders.current.delete(it.id);
        return { ...it, state: 'cancelled', error: null };
      });
    });
  }, []);

  return { items, add, addMany, pause, resume, retry, cancel, overwrite, skip, rename, dismiss, clearFinished, stopSession };
}
