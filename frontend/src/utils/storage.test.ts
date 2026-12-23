// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false }));

// Fresh module per test so the in-memory token cache resets between cases.
async function load() {
  vi.resetModules();
  return import('./storage');
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('safe localStorage helpers', () => {
  it('swallow storage failures instead of throwing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const { safeGetItem, safeSetItem } = await load();
    expect(safeGetItem('k')).toBeNull();
    expect(() => safeSetItem('k', 'v')).not.toThrow();
  });
});

describe('authStorage (browser backend)', () => {
  it('persists and reads back both tokens', async () => {
    const { authStorage } = await load();
    await authStorage.setTokens('tok', 'refresh');
    expect(authStorage.getToken()).toBe('tok');
    expect(authStorage.getRefreshToken()).toBe('refresh');
    expect(localStorage.getItem('auth_token')).toBe('tok');
    expect(localStorage.getItem('refresh_token')).toBe('refresh');
  });

  it('hydrates the token cache from pre-existing localStorage', async () => {
    localStorage.setItem('auth_token', 'existing');
    const { authStorage } = await load();
    expect(authStorage.getToken()).toBe('existing');
  });

  it('clears both tokens on clearAuth', async () => {
    const { authStorage } = await load();
    await authStorage.setTokens('a', 'r');

    void authStorage.clearAuth();
    expect(authStorage.getToken()).toBeNull();
    expect(authStorage.getRefreshToken()).toBeNull();
    expect(localStorage).toHaveLength(0);
  });

  it('applies token changes from other tabs via the storage event', async () => {
    const { authStorage } = await load();
    await authStorage.setTokens('tok', 'refresh');

    window.dispatchEvent(
      new StorageEvent('storage', { key: 'refresh_token', newValue: 'rotated' }),
    );
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: 'fresh' }));

    expect(authStorage.getRefreshToken()).toBe('rotated');
    expect(authStorage.getToken()).toBe('fresh');
  });
});
