// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Entries = Map<string, unknown>;

const store = vi.hoisted(() => {
  const state = { disk: new Map() as Entries, memory: new Map() as Entries };
  const flush = async (memory: Entries) => {
    state.disk = new Map(memory);
  };
  return Object.assign(state, { flush, save: vi.fn(flush), open: vi.fn(async () => {}) });
});

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-store', () => ({
  load: async () => {
    await store.open();
    const { memory } = store;
    return {
      get: async (key: string) => memory.get(key),
      set: async (key: string, value: unknown) => void memory.set(key, value),
      delete: async (key: string) => memory.delete(key),
      save: () => store.save(memory),
    };
  },
}));

const REMOVAL_PENDING_KEY = 'auth_removal_pending';
const OLD_TOKENS = { auth_token: 'old', refresh_token: 'old-refresh' };

async function launch() {
  vi.resetModules();
  store.memory = new Map(store.disk);
  const [{ authStorage }, { authService }] = await Promise.all([
    import('./storage'),
    import('@/services/authService'),
  ]);
  await authStorage.hydrate();
  return { authStorage, authService };
}

beforeEach(() => {
  localStorage.clear();
  store.disk = new Map(Object.entries(OLD_TOKENS));
  store.save.mockReset().mockImplementation(store.flush);
  store.open.mockReset().mockResolvedValue();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('finishes logout only after the tokens are removed from the store', async () => {
  const { authService } = await launch();
  let finishSave = () => {};
  store.save.mockImplementation(async (memory) => {
    await new Promise<void>((resolve) => (finishSave = resolve));
    await store.flush(memory);
  });
  const onLoggedOut = vi.fn();

  const loggedOut = authService.logout(vi.fn()).then(onLoggedOut);
  await vi.waitFor(() => expect(store.save).toHaveBeenCalled());
  await new Promise((resolve) => setTimeout(resolve));
  expect(onLoggedOut).not.toHaveBeenCalled();

  finishSave();
  await loggedOut;
  expect(store.disk.size).toBe(0);
  expect(localStorage.getItem(REMOVAL_PENDING_KEY)).toBeNull();
});

it('retries a failed removal at the next launch instead of restoring the tokens', async () => {
  const { authService, authStorage } = await launch();
  store.save.mockRejectedValueOnce(new Error('disk full'));

  await authService.logout(vi.fn());
  expect(authStorage.getToken()).toBeNull();
  expect(authStorage.getRefreshToken()).toBeNull();
  expect(Object.fromEntries(store.disk)).toEqual(OLD_TOKENS);
  const markerAfterLogout = localStorage.getItem(REMOVAL_PENDING_KEY);

  const relaunched = await launch();
  expect(relaunched.authStorage.getToken()).toBeNull();
  expect(relaunched.authStorage.getRefreshToken()).toBeNull();
  expect(store.disk.size).toBe(0);
  expect(markerAfterLogout).not.toBeNull();
  expect(localStorage.getItem(REMOVAL_PENDING_KEY)).toBeNull();
});

it('shares one store read between the app and the cache restore', async () => {
  const { authStorage } = await launch();

  expect(authStorage.hydrate()).toBe(authStorage.hydrate());
});

it('keeps a session signed in after a failed removal', async () => {
  const { authService, authStorage } = await launch();
  store.save.mockRejectedValueOnce(new Error('disk full'));
  await authService.logout(vi.fn());

  await authStorage.setTokens('new', 'new-refresh');

  const relaunched = await launch();
  expect(relaunched.authStorage.getToken()).toBe('new');
  expect(relaunched.authStorage.getRefreshToken()).toBe('new-refresh');
});

it('stops waiting for a store write that never settles', async () => {
  const { authService } = await launch();
  store.save.mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers();
  const onLoggedOut = vi.fn();

  void authService.logout(vi.fn()).then(onLoggedOut);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(onLoggedOut).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);

  expect(onLoggedOut).toHaveBeenCalled();
  expect(localStorage.getItem(REMOVAL_PENDING_KEY)).not.toBeNull();
});

it('stays signed out when a rotation is saved but the following removal fails', async () => {
  const { authStorage } = await launch();
  let finishRotation = () => {};
  store.save
    .mockImplementationOnce(async (memory) => {
      await new Promise<void>((resolve) => (finishRotation = resolve));
      await store.flush(memory);
    })
    .mockRejectedValueOnce(new Error('disk full'));

  const rotated = authStorage.setTokens('rotated', 'rotated-refresh');
  await vi.waitFor(() => expect(store.save).toHaveBeenCalled());
  const signedOut = authStorage.clearAuth();
  finishRotation();
  await Promise.all([rotated, signedOut]);

  const relaunched = await launch();
  expect(relaunched.authStorage.getToken()).toBeNull();
});

it('removes the tokens after a rotation that was still being saved', async () => {
  const { authStorage } = await launch();
  let finishRotation = () => {};
  store.save.mockImplementationOnce(async (memory) => {
    const rotatedEntries = new Map(memory);
    await new Promise<void>((resolve) => (finishRotation = resolve));
    await store.flush(rotatedEntries);
  });

  const rotated = authStorage.setTokens('rotated', 'rotated-refresh');
  await vi.waitFor(() => expect(store.save).toHaveBeenCalled());
  const signedOut = authStorage.clearAuth();
  await new Promise((resolve) => setTimeout(resolve));
  finishRotation();
  await Promise.all([rotated, signedOut]);

  expect(store.disk.size).toBe(0);
});

it('stays signed out when the removal and the next sign-in both fail to save', async () => {
  const { authService, authStorage } = await launch();
  store.save.mockRejectedValue(new Error('disk full'));
  await authService.logout(vi.fn());
  await authStorage.setTokens('new', 'new-refresh');

  const relaunched = await launch();
  expect(relaunched.authStorage.getToken()).toBeNull();
  expect(localStorage.getItem(REMOVAL_PENDING_KEY)).not.toBeNull();
});

it('stays signed out at the next launch when the store fails to load during sign-out', async () => {
  store.open.mockRejectedValue(new Error('store unavailable'));
  const { authService } = await launch();
  await authService.logout(vi.fn());
  expect(Object.fromEntries(store.disk)).toEqual(OLD_TOKENS);
  const markerAfterLogout = localStorage.getItem(REMOVAL_PENDING_KEY);

  store.open.mockResolvedValue();
  const relaunched = await launch();
  expect(relaunched.authStorage.getToken()).toBeNull();
  expect(markerAfterLogout).not.toBeNull();
});

it('signs out when clearing the local state throws', async () => {
  const { authService, authStorage } = await launch();

  await expect(
    authService.logout(() => {
      throw new Error('quota exceeded');
    }),
  ).resolves.toBeUndefined();

  expect(authStorage.getToken()).toBeNull();
  expect(store.disk.size).toBe(0);
});
