import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, act, waitFor } from '@testing-library/react';
import { AuthProvider, useAuth } from './AuthContext';
import { saveRecent, saveViewMode, loadRecent, loadViewMode } from '@/lib/files/prefs';

// vi.mock is hoisted above the imports.
vi.mock('@/services/api', () => ({
  default: {
    get: vi.fn(() => Promise.reject(new Error('no session'))),
    post: vi.fn(() => Promise.resolve({ data: { success: true } })),
    interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
  },
}));


function Grab({ onAuth }) {
  onAuth(useAuth());
  return null;
}

describe('AuthContext sign-out (security review #2, INFO)', () => {
  beforeEach(() => localStorage.clear());

  it('logout forgets Files recents (servers + paths) but not the view choice', async () => {
    saveRecent('u1', [{ serverId: 's1', path: '/srv/secret' }]);
    saveViewMode('u1', 'grid');
    let auth;
    render(
      <AuthProvider>
        <Grab onAuth={(a) => (auth = a)} />
      </AuthProvider>
    );
    await waitFor(() => expect(auth).toBeTruthy());
    await act(async () => {
      await auth.logout();
    });
    expect(loadRecent('u1')).toEqual([]);
    expect(loadViewMode('u1')).toBe('grid');
  });
});
