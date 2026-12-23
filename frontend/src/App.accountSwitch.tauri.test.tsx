// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => ({
  tokens: new Map<string, unknown>(),
  save: vi.fn(async () => {}),
}));

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
  invoke: () => new Promise(() => {}),
}));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ show: async () => {} }) }));
vi.mock('@tauri-apps/plugin-store', () => ({
  load: async () => ({
    get: async (key: string) => store.tokens.get(key),
    set: async (key: string, value: unknown) => void store.tokens.set(key, value),
    delete: async (key: string) => store.tokens.delete(key),
    save: store.save,
  }),
}));

const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`;
const CLIENT = { timestamp: 1, buster: '', clientState: { queries: [], mutations: [] } };

beforeEach(() => {
  vi.resetModules();
  store.save.mockClear();
  localStorage.clear();
  store.tokens = new Map([['auth_token', jwt('user-A')]]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function launchApp() {
  const replace = vi.fn();
  const { origin, protocol, host, pathname } = window.location;
  vi.stubGlobal('location', { origin, protocol, host, pathname, search: '', hash: '', replace });
  const { authStorage } = await import('@/utils/storage');
  const { default: App } = await import('./App');
  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <App />
      </QueryClientProvider>,
    );
  });
  await vi.waitFor(() => expect(authStorage.getPageAccountId()).toBe('user-A'));
  return { authStorage, replace };
}

it('waits for the stored token before it decides whose cache was persisted', async () => {
  const stored = { ...CLIENT, accountId: 'user-A' };
  localStorage.setItem('agentrove-query-cache', JSON.stringify(stored));
  const { persistOptions } = await import('@/lib/queryClient');

  expect(await persistOptions.persister.restoreClient()).toEqual(stored);
});

it('starts a new page for another account only after its tokens are saved', async () => {
  const { authStorage, replace } = await launchApp();

  let finishSave = () => {};
  store.save.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
  await act(async () => {
    void authStorage.setTokens(jwt('user-B'), 'refresh-B');
    await vi.waitFor(() => expect(store.save).toHaveBeenCalled());
  });
  expect(replace).not.toHaveBeenCalled();

  await act(async () => finishSave());
  expect(replace).toHaveBeenCalledWith('/');
}, 20_000);

it('waits for a token write queued while an earlier one is pending', async () => {
  const { authStorage, replace } = await launchApp();
  const finishSaves: (() => void)[] = [];
  const pendingSave = () => new Promise<void>((resolve) => finishSaves.push(resolve));
  store.save.mockImplementationOnce(pendingSave).mockImplementationOnce(pendingSave);

  await act(async () => {
    void authStorage.setTokens(jwt('user-B'), 'refresh-B');
    await vi.waitFor(() => expect(finishSaves).toHaveLength(1));
  });
  await act(async () => {
    void authStorage.setTokens(jwt('user-C'), 'refresh-C');
    finishSaves[0]();
    await vi.waitFor(() => expect(finishSaves).toHaveLength(2));
  });
  expect(replace).not.toHaveBeenCalled();

  await act(async () => finishSaves[1]());
  expect(replace).toHaveBeenCalledWith('/');
}, 20_000);
