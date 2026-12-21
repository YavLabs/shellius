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
  it('maps the security review #2 codes', () => {
    expect(filesErrorMessage(err('TOO_MANY_SESSIONS'))).toMatch(/Close one/);
    expect(filesErrorMessage(err('WRONG_PROTOCOL'))).toMatch(/for RDP/);
    expect(filesErrorMessage(err('FILES_ONLY_READ_ONLY'))).toMatch(/download-only/);
    expect(filesErrorMessage(err('TREE_CHANGED'))).toMatch(/stopped/);
    expect(filesErrorMessage(err('UNSAFE_TREE'))).toMatch(/other users/);
    expect(filesErrorMessage(err('DELETE_LIMIT_EXCEEDED'))).toMatch(/Nothing was deleted/);
    expect(filesErrorMessage(err('TOO_MANY_TRANSFERS'))).toMatch(/6 across your sessions/);
  });
  it('falls back to the existing messages', () => {
    expect(filesErrorMessage(err('PATH_NOT_FOUND'))).toMatch(/no longer exists/);
    expect(filesErrorMessage(null, 'x')).toBe('x');
  });
});
