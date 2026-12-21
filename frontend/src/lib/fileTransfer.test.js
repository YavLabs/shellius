import { describe, it, expect } from 'vitest';
import {
  formatBytes,
  formatEta,
  joinPath,
  parentPath,
  baseName,
  pathSegments,
  validEntryName,
  fileErrorMessage,
  uploadCheckboxState,
  resolveDownloadUrl,
  canDownload,
  canModify,
  transferActionLabel,
  fileTransferModeLabel,
} from '@/lib/fileTransfer';

const apiErr = (status, code, message = 'server said') => ({ response: { status, data: { error: { code, message } } } });

describe('fileTransfer helpers', () => {
  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(16777216)).toBe('16 MB');
    expect(formatBytes(10737418240)).toBe('10 GB');
    expect(formatBytes(undefined)).toBe('');
  });

  it('formats time left', () => {
    expect(formatEta(null)).toBe('');
    expect(formatEta(12)).toBe('12 s left');
    expect(formatEta(180)).toBe('3 min left');
    expect(formatEta(3900)).toBe('1 h 5 min left');
  });

  it('handles POSIX paths', () => {
    expect(joinPath('/home/a', 'x')).toBe('/home/a/x');
    expect(joinPath('/', 'x')).toBe('/x');
    expect(parentPath('/home/a/')).toBe('/home');
    expect(parentPath('/home')).toBe('/');
    expect(parentPath('/')).toBe('/');
    expect(baseName('/home/a/logs')).toBe('logs');
    expect(pathSegments('/home/a').map((s) => s.path)).toEqual(['/', '/home', '/home/a']);
  });

  it('validates entry names', () => {
    expect(validEntryName('ok.txt')).toBeNull();
    expect(validEntryName('')).toMatch(/enter a name/i);
    expect(validEntryName('..')).toMatch(/reserved/);
    expect(validEntryName('a/b')).toMatch(/\//);
  });

  it('maps contract error codes to friendly messages', () => {
    expect(fileErrorMessage(apiErr(403, 'UPLOAD_NOT_ALLOWED'))).toMatch(/not granted/i);
    expect(fileErrorMessage(apiErr(409, 'NOT_EMPTY'))).toMatch(/not empty/i);
    expect(fileErrorMessage(apiErr(413, 'ZIP_LIMIT_EXCEEDED'))).toMatch(/zip/i);
    expect(fileErrorMessage(apiErr(404, 'SESSION_NOT_FOUND'))).toMatch(/ended/i);
    expect(fileErrorMessage({ code: 'MANIFEST_MISMATCH' })).toMatch(/integrity/i);
    // Codes added by the 2.2.0 security review.
    expect(fileErrorMessage(apiErr(403, 'SFTP_PERMISSION_DENIED'))).toMatch(/permission denied/i);
    expect(fileErrorMessage(apiErr(409, 'CHUNK_CONFLICT'))).toMatch(/changed/i);
    expect(fileErrorMessage(apiErr(409, 'UPLOAD_COMPLETING'))).toMatch(/finishing/i);
    expect(fileErrorMessage(apiErr(429, 'CHUNK_IN_PROGRESS'))).toMatch(/still being received/i);
    expect(fileErrorMessage(apiErr(500, 'SOMETHING_NEW', 'Boom'))).toBe('Boom');
    expect(fileErrorMessage({ code: 'ERR_NETWORK', message: 'Network Error' })).toMatch(/network/i);
  });

  it('upload checkbox follows the intent fileTransfer', () => {
    // Shown but disabled, with the reason, when the policy rules upload out.
    for (const mode of ['DISABLED', 'DOWNLOAD_ONLY']) {
      expect(uploadCheckboxState(mode)).toMatchObject({ visible: true, locked: true, checked: false, send: false });
      expect(uploadCheckboxState(mode).note).toMatch(/policy/);
    }
    expect(uploadCheckboxState(undefined).visible).toBe(false);
    expect(uploadCheckboxState('UPLOAD_ON_REQUEST')).toMatchObject({ visible: true, locked: false, checked: null, send: true });
    expect(uploadCheckboxState('FULL')).toMatchObject({ visible: true, locked: true, checked: true, send: true });
  });

  it('modes', () => {
    expect(canDownload('NONE')).toBe(false);
    expect(canDownload('DOWNLOAD')).toBe(true);
    expect(canModify('DOWNLOAD')).toBe(false);
    expect(canModify('FULL')).toBe(true);
    expect(fileTransferModeLabel('DOWNLOAD')).toBe('Download only');
    expect(fileTransferModeLabel(null)).toBeNull();
  });

  it('resolves the ticket url against an absolute API base only', () => {
    expect(resolveDownloadUrl('/api/file-download?t=abc', '/api')).toBe('/api/file-download?t=abc');
    expect(resolveDownloadUrl('/api/file-download?t=abc', 'https://api.example.test/api')).toBe(
      'https://api.example.test/api/file-download?t=abc'
    );
    expect(resolveDownloadUrl('https://x.test/d?t=1', '/api')).toBe('https://x.test/d?t=1');
  });

  it('labels transfer actions', () => {
    expect(transferActionLabel('session.file.upload')).toBe('Uploaded');
    expect(transferActionLabel('download_zip')).toBe('Downloaded as zip');
  });
});
