import { describe, it, expect } from 'vitest';
import { filesErrorMessage } from './errors';

const err = (code) => ({ response: { status: 400, data: { error: { code, message: code } } } });

describe('filesErrorMessage', () => {
  it('maps the Files backend codes', () => {
    expect(filesErrorMessage(err('SFTP_UNAVAILABLE'))).toMatch(/does not offer SFTP/);
    expect(filesErrorMessage(err('DELETE_LIMIT_EXCEEDED'))).toMatch(/Too much to delete/);
    expect(filesErrorMessage(err('INVALID_MOVE'))).toMatch(/not possible/);
    expect(filesErrorMessage(err('NOT_SAME_FOLDER'))).toMatch(/same folder/);
    expect(filesErrorMessage(err('TOO_MANY_ITEMS'))).toMatch(/1,000/);
    expect(filesErrorMessage(err('FILES_ONLY_POLICY'))).toMatch(/RDP is not available/);
    expect(filesErrorMessage({ code: 'INVALID_MOVE' })).toMatch(/not possible/);
  });
  it('falls back to the existing messages', () => {
    expect(filesErrorMessage(err('PATH_NOT_FOUND'))).toMatch(/no longer exists/);
    expect(filesErrorMessage(null, 'x')).toBe('x');
  });
});
