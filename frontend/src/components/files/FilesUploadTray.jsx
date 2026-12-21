import { useLocation } from 'react-router-dom';
import UploadTray from '@/components/files/UploadTray';
import { useFilesUploads } from '@/context/FilesUploadsContext';

/**
 * Mounted once in AppLayout. The tray shows on the Files page, and on any
 * other page while Files uploads are still running (so leaving the page never
 * hides an upload in progress).
 */
function FilesUploadTray() {
  const { pathname } = useLocation();
  const uploads = useFilesUploads();
  if (pathname !== '/files' && !uploads.running) return null;
  return <UploadTray uploads={uploads} />;
}

export default FilesUploadTray;
