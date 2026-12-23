// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSidebarChannelActions } from '@/components/layout/Sidebar/useSidebarChannelActions';
import { useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { apiClient } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { authService } from '@/services/authService';
import { useChannelStore } from '@/store/channelStore';
import { useUIStore } from '@/store/uiStore';
import type { Channel, ChannelEnvelope } from '@/types/channel.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { authStorage } from '@/utils/storage';

const { save, sendNotification, feeds, FakeEventSource } = vi.hoisted(() => {
  const feeds: EventTarget[] = [];
  class FakeEventSource extends EventTarget {
    constructor() {
      super();
      feeds.push(this);
    }

    close() {}
  }
  return { save: vi.fn(async () => {}), sendNotification: vi.fn(), feeds, FakeEventSource };
});

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => true, invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-store', () => ({
  load: async () => ({ set: async () => {}, delete: async () => true, save }),
}));

vi.mock('@tauri-apps/plugin-notification', () => ({
  isPermissionGranted: async () => true,
  requestPermission: vi.fn(),
  sendNotification,
}));
vi.mock('@/services/authEventSource', () => ({ AuthEventSource: FakeEventSource }));

const PERSISTED_QUERIES_KEY = 'agentrove-query-cache';

afterEach(() => {
  vi.useRealTimers();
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

it('does not replay a delete sent during the token removal as the next account', async () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub, exp }))}.s`;
  const accountB = jwt('user-B');
  const deletes: ((response: Response) => void)[] = [];
  const fetchMock = vi.fn((url: string) => {
    if (url.endsWith('/auth/jwt/login')) {
      const pair = { access_token: accountB, refresh_token: 'refresh-B' };
      return Promise.resolve(new Response(JSON.stringify(pair)));
    }
    if (url.endsWith('/chat/chats/all')) {
      if (deletes.length > 0) return Promise.resolve(new Response('{}'));
      return new Promise<Response>((resolve) => deletes.push(resolve));
    }
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  vi.stubGlobal('fetch', fetchMock);
  await authStorage.setTokens(jwt('user-A'), 'refresh-A');
  let finishSave = () => {};
  save.mockClear();
  save.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
  const { result } = renderHook(() => useLogoutMutation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  const loggedOut = result.current.mutateAsync();
  await vi.waitFor(() => expect(save).toHaveBeenCalled());

  const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
  const ownerDuringRemoval = authStorage.getPageAccountId();
  finishSave();
  await loggedOut;
  expect(authStorage.getPageAccountId()).toBeNull();
  await authService.login({ username: 'b@example.com', password: 'password' });
  deletes[0](new Response(null, { status: 401 }));

  expect(await pending).toMatchObject({ status: 0 });
  const sent = fetchMock.mock.calls.filter(([url]) => url.endsWith('/chat/chats/all'));
  expect(sent).toHaveLength(1);
  expect(authStorage.getToken()).toBe(accountB);
  expect(authStorage.getRefreshToken()).toBe('refresh-B');
  expect(ownerDuringRemoval).toBe('user-A');
});

describe('while the token store is slow', () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = (sub: string, id = '') => `h.${btoa(JSON.stringify({ sub, id, exp }))}.s`;
  const pair = (access: string) =>
    new Response(JSON.stringify({ access_token: access, refresh_token: 'renewed' }));

  const holdSave = () => {
    let finishSave = () => {};
    save.mockClear();
    save.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
    return () => finishSave();
  };

  it.each([
    { signsInAs: 'user-A', replacesPage: false },
    { signsInAs: 'user-B', replacesPage: true },
  ])('keeps the page owned by user-A when $signsInAs signs in during a sign-out', async (row) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/auth/jwt/login')
          ? pair(jwt(row.signsInAs, 'new'))
          : new Response(null, { status: 204 }),
      ),
    );
    authStorage.releaseAccount();
    await authStorage.setTokens(jwt('user-A'), 'refresh-A');
    const finishSave = holdSave();
    const loggedOut = authService.logout(() => {});
    await vi.waitFor(() => expect(save).toHaveBeenCalled());

    const loggedIn = authService.login({ username: 'a@example.com', password: 'password' });
    await vi.waitFor(() => expect(authStorage.getToken()).toBe(jwt(row.signsInAs, 'new')));
    finishSave();
    await Promise.all([loggedOut, loggedIn]);

    expect(authStorage.getPageAccountId()).toBe('user-A');
    expect(authStorage.hasAccountChanged()).toBe(row.replacesPage);
  });

  it.each([
    { then: 'user-B signs in', signsIn: true, pageAccount: 'user-A' },
    { then: 'nobody signs in', signsIn: false, pageAccount: null },
  ])(
    'ends a removal that outlasted the wait with page account $pageAccount when $then',
    async (row) => {
      vi.useFakeTimers();
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) =>
          url.endsWith('/auth/jwt/login')
            ? pair(jwt('user-B'))
            : new Response(null, { status: 204 }),
        ),
      );
      authStorage.releaseAccount();
      await authStorage.setTokens(jwt('user-A'), 'refresh-A');
      const finishSave = holdSave();
      const loggedOut = authService.logout(() => {});
      await vi.advanceTimersByTimeAsync(5_000);
      await loggedOut;

      const loggedIn = row.signsIn
        ? authService.login({ username: 'b@example.com', password: 'password' })
        : undefined;
      await vi.advanceTimersByTimeAsync(0);
      const replacesPageAtSignIn = authStorage.hasAccountChanged();
      finishSave();
      await loggedIn;
      await vi.advanceTimersByTimeAsync(0);

      expect(replacesPageAtSignIn).toBe(row.signsIn);
      expect(authStorage.getPageAccountId()).toBe(row.pageAccount);
    },
  );

  it('does not re-send a request whose refreshed token is saved after a sign-out', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/auth/jwt/refresh')) return pair(jwt('user-A', 'renewed'));
      if (!url.endsWith('/chat/chats/all')) return new Response(null, { status: 204 });
      const sent = fetchMock.mock.calls.filter(([sentUrl]) => sentUrl === url);
      return new Response('{}', { status: sent.length > 1 ? 200 : 401 });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', {
      locks: { request: (_name: string, callback: () => unknown) => callback() },
    });
    authStorage.releaseAccount();
    await authStorage.setTokens(jwt('user-A'), 'refresh-A');
    const finishSave = holdSave();
    const pending = apiClient.delete('/chat/chats/all').catch((error: unknown) => error);
    await vi.waitFor(() => expect(save).toHaveBeenCalled());

    const loggedOut = authService.logout(() => {});
    await vi.waitFor(() => expect(authStorage.getToken()).toBeNull());
    finishSave();
    await loggedOut;

    expect(await pending).toMatchObject({ status: 0 });
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/chat/chats/all'))).toHaveLength(1);
  });
});

it('keeps the page account when the local state was not cleared', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  authStorage.releaseAccount();
  await authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: 'user-A' }))}.s`, 'refresh-A');

  await authService.logout(() => {
    throw new Error('storage blocked');
  });

  expect(authStorage.getToken()).toBeNull();
  expect(authStorage.getPageAccountId()).toBe('user-A');
});

it('shows no notification for a channel reply while the stored tokens are being removed', async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(apiClient, 'getValidToken').mockResolvedValue('access');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  await authStorage.setTokens('access', 'refresh');
  const onSuccess = vi.fn();
  const { result } = renderHook(
    () => {
      useSidebarChannelActions({
        machineChannels: [{ machineId: LOCAL_MACHINE_ID, channel: { id: 'ch1' } as Channel }],
        selectedChannelId: null,
        isMobile: false,
        navigate: vi.fn(),
        scrollContainerRef: { current: null },
      });
      return useLogoutMutation({ onSuccess });
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>{children}</MemoryRouter>
        </QueryClientProvider>
      ),
    },
  );
  await act(() => vi.advanceTimersByTimeAsync(0));
  const deliver = (envelope: ChannelEnvelope) =>
    feeds[0].dispatchEvent(new MessageEvent('stream', { data: JSON.stringify(envelope) }));
  const activity = { epoch: 'e1', waiting_member_ids: [], retrying_member_ids: [] };
  deliver({
    channelId: 'ch1',
    kind: 'channel_member_activity',
    payload: { ...activity, version: 1, member_ids: ['m1'] },
  });
  expect(useChannelStore.getState().activity.ch1.member_ids).toEqual(['m1']);
  let finishSave = () => {};
  save.mockClear();
  save.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
  const loggedOut = result.current.mutateAsync();
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(save).toHaveBeenCalled();

  deliver({
    channelId: 'ch1',
    kind: 'channel_member_activity',
    payload: {
      ...activity,
      version: 2,
      member_ids: [],
      completed: { title: '#Review', body: 'The secret reply.' },
    },
  });
  await act(() => vi.advanceTimersByTimeAsync(3_000));

  expect(onSuccess).not.toHaveBeenCalled();
  expect(sendNotification.mock.calls).toEqual([]);
  expect(useChannelStore.getState().completedChannelIds.size).toBe(0);
  finishSave();
  await act(() => loggedOut);
});
