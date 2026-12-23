// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { apiClient } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { useUIStore } from '@/store/uiStore';
import { authStorage } from '@/utils/storage';

const save = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-store', () => ({
  load: async () => ({ set: async () => {}, delete: async () => true, save }),
}));

const PERSISTED_QUERIES_KEY = 'agentrove-query-cache';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('has cleared the local state when a request during the token removal redirects', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      if (url.endsWith('/auth/jwt/logout')) throw new TypeError('Failed to fetch');
      return new Response(null, { status: 401 });
    }),
  );
  await authStorage.setTokens('access', 'refresh');
  useUIStore.setState({ lastThread: { kind: 'chat', id: 'chat-1' } });
  queryClient.setQueryData([queryKeys.auth.user], { id: 'user-1' });
  localStorage.setItem(PERSISTED_QUERIES_KEY, 'cached');

  const localState = () => ({
    lastThread: useUIStore.getState().lastThread,
    persistedLastThread: JSON.parse(localStorage.getItem('ui-storage')!).state.lastThread,
    user: queryClient.getQueryData([queryKeys.auth.user]),
    persistedQueries: localStorage.getItem(PERSISTED_QUERIES_KEY),
  });
  const atRedirect: ReturnType<typeof localState>[] = [];
  vi.stubGlobal('location', {
    pathname: '/chat/chat-1',
    replace: () => atRedirect.push(localState()),
  });

  let finishSave = () => {};
  save.mockClear();
  save.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
  const onSuccess = vi.fn();
  const { result } = renderHook(() => useLogoutMutation({ onSuccess }), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  const loggedOut = result.current.mutateAsync();
  await vi.waitFor(() => expect(save).toHaveBeenCalled());

  await expect(apiClient.get('/inbox')).rejects.toThrow('Session expired');

  expect(atRedirect).toEqual([
    { lastThread: null, persistedLastThread: null, user: undefined, persistedQueries: null },
  ]);
  expect(onSuccess).not.toHaveBeenCalled();
  finishSave();
  await loggedOut;
  expect(onSuccess).toHaveBeenCalled();
});
