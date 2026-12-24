// @vitest-environment jsdom
import { afterEach, describe, it, expect, vi } from 'vitest';
import { MutationObserver, onlineManager, QueryClient, type Query } from '@tanstack/react-query';
import { persistQueryClientSave } from '@tanstack/react-query-persist-client';
import { authStorage } from '@/utils/storage';
import { persistOptions } from './queryClient';

const CACHE_KEY = 'agentrove-query-cache';
const SAVED_CHATS_KEY = 'agentrove-saved-chats';

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => true,
}));

const shouldPersist = persistOptions.dehydrateOptions!.shouldDehydrateQuery!;

function successfulQuery(key: readonly unknown[]): Query {
  const client = new QueryClient();
  client.setQueryData(key, { ok: true });
  return client.getQueryCache().find({ queryKey: key })!;
}

describe('shouldPersistQuery', () => {
  it.each([
    ['the infinite chats list', ['machine', 'local', 'chats', 'infinite'], true],
    ['the auth user', ['auth-user'], true],
    ['the top-level workspaces list', ['machine', 'local', 'workspaces'], true],
    ['a machine chat page', ['machine', 'm1', 'chats', 'page', 1], true],
    ['machine settings', ['machine', 'm1', 'settings'], false],
    ['messages', ['messages', 'chat-1'], false],
    ['settings, which carry secrets', ['machine', 'local', 'settings'], false],
    [
      'a nested workspaces resource',
      ['machine', 'local', 'workspaces', 'ws-1', 'resources'],
      false,
    ],
  ])('%s → %s', (_label, key, expected) => {
    expect(shouldPersist(successfulQuery(key))).toBe(expected);
  });
});

describe('persister', () => {
  afterEach(() => {
    vi.useRealTimers();
    onlineManager.setOnline(true);
  });

  it('writes nothing after a sign-out in another tab whose storage event is pending', async () => {
    vi.useFakeTimers();
    const client = { timestamp: 1, buster: '', clientState: { queries: [], mutations: [] } };
    await authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: 'user-A' }))}.s`, 'refresh-A');
    void persistOptions.persister.persistClient(client);
    await vi.advanceTimersByTimeAsync(1000);
    expect(localStorage.getItem(CACHE_KEY)).toContain('user-A');

    void persistOptions.persister.persistClient(client);
    for (const key of [CACHE_KEY, 'auth_token', 'refresh_token']) localStorage.removeItem(key);
    await vi.advanceTimersByTimeAsync(1000);

    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });

  it("removes another account's saved chats at start, with no query cache stored", async () => {
    vi.resetModules();
    localStorage.clear();
    const start = await import('./queryClient');
    localStorage.setItem('auth_token', `h.${btoa(JSON.stringify({ sub: 'user-B' }))}.s`);
    localStorage.setItem(SAVED_CHATS_KEY, JSON.stringify({ v: 1, accountId: 'user-A', chats: [] }));
    await start.persistOptions.persister.restoreClient();
    expect(localStorage.getItem(SAVED_CHATS_KEY)).toBeNull();
  });

  it('does not write an action paused offline', async () => {
    vi.useFakeTimers();
    await authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: 'user-A' }))}.s`, 'refresh-A');
    const queryClient = new QueryClient();
    queryClient.setQueryData(['auth-user'], { username: 'A' });
    onlineManager.setOnline(false);
    const login = new MutationObserver<void, Error, object>(queryClient, {
      mutationFn: async () => {},
    });
    void login.mutate({ username: 'a@example.com', password: 'secret' });
    expect(login.getCurrentResult().isPaused).toBe(true);

    await persistQueryClientSave({ queryClient, ...persistOptions });
    await vi.advanceTimersByTimeAsync(1000);

    const { clientState } = JSON.parse(localStorage.getItem(CACHE_KEY)!);
    expect(clientState.queries).toHaveLength(1);
    expect(clientState.mutations).toEqual([]);
  });
});
