import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import useFileUploads from '@/hooks/useFileUploads';
import { hasRunningUploads } from '@/lib/files/uploadTray';

/**
 * FilesUploadsContext — the Files page's upload queue, lifted above the
 * router outlet (mounted in AppLayout) so uploads keep running when the
 * user opens another page, and so the tray can show uploads across every
 * folder and server at once (2.2.0-files-page.md "Upload tray").
 *
 * The terminal workspace's Files panel keeps its own queue (one per panel);
 * this one is only for the standalone Files page.
 *
 * `onUploaded(fn)` subscribes to completed uploads (the page refreshes the
 * folder on screen). While anything is queued, uploading or paused, leaving
 * the site asks for confirmation (beforeunload).
 */
const FilesUploadsContext = createContext(null);

export function FilesUploadsProvider({ children }) {
  const listeners = useRef(new Set());
  const uploads = useFileUploads({
    maxActive: 2,
    onComplete: (item, res) => {
      for (const fn of listeners.current) {
        try {
          fn(item, res);
        } catch {
          /* a listener's bug must not stop the queue */
        }
      }
    },
  });

  const onUploaded = useCallback((fn) => {
    listeners.current.add(fn);
    return () => listeners.current.delete(fn);
  }, []);

  const running = hasRunningUploads(uploads.items);
  useEffect(() => {
    if (!running) return undefined;
    const warn = (e) => {
      e.preventDefault();
      // Chrome needs returnValue set; the text itself is never shown.
      e.returnValue = 'Uploads are still running. Leave anyway?';
      return e.returnValue;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  const value = useMemo(() => ({ ...uploads, onUploaded, running }), [uploads, onUploaded, running]);
  return <FilesUploadsContext.Provider value={value}>{children}</FilesUploadsContext.Provider>;
}

export function useFilesUploads() {
  const ctx = useContext(FilesUploadsContext);
  if (!ctx) throw new Error('useFilesUploads must be used within a FilesUploadsProvider');
  return ctx;
}

export default FilesUploadsContext;
