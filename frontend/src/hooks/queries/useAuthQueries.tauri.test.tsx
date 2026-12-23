// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useSidebarChannelActions } from '@/components/layout/Sidebar/useSidebarChannelActions';
import { useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { apiClient } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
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
