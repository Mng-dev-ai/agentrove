// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { queryClient } from '@/lib/queryClient';
import { chatService } from '@/services/chatService';
import { inboxService } from '@/services/inboxService';
import { instanceService } from '@/services/instanceService';
import { useAuthStore } from '@/store/authStore';
import { useLaunchGateStore, useLaunchSettled } from '@/store/launchGateStore';
import { useMachineStore } from '@/store/machineStore';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { evictThread } from './chatListCache';
import { infiniteChatsQueryKey, useInfiniteChatsQuery } from './useChatQueries';
import { useInboxAcrossMachines } from './useInboxQueries';
import { useMachineCapability, useOutsideFilesSupport, useUploadLimits } from './useMachineQueries';

const REMOTE_ID = 'vps';

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

beforeEach(() => {
  useAuthStore.setState({ isAuthenticated: true });
  useMachineStore.setState({
    machines: [{ id: REMOTE_ID, name: 'VPS', url: 'https://vps.test', pairing: null }],
    connections: { [REMOTE_ID]: { status: 'online' } },
  });
  useLaunchGateStore.setState({ settled: false });
});

afterEach(() => {
  vi.restoreAllMocks();
  queryClient.clear();
  useAuthStore.setState({ isAuthenticated: false });
  useMachineStore.setState({ machines: [], connections: {} });
  useLaunchGateStore.setState({ settled: true });
});

it.each([
  { sidebar: 'open', heldRequests: 2 },
  { sidebar: 'closed', heldRequests: 0 },
])('with the sidebar $sidebar, requests $heldRequests inboxes while held', (row) => {
  useUIStore.setState({ sidebarOpen: row.sidebar === 'open' });
  const listInbox = vi.spyOn(inboxService, 'listInbox').mockReturnValue(new Promise(() => {}));
  renderHook(() => useInboxAcrossMachines(), { wrapper });
  expect(listInbox).toHaveBeenCalledTimes(row.heldRequests);

  act(() => useLaunchGateStore.getState().release());
  expect(listInbox).toHaveBeenCalledTimes(2);
});

it("refetches the last session's chat list once after an eviction while held", () => {
  const page = { items: [{ id: 'A' }], page: 1, pages: 1, per_page: 25, total: 1 };
  queryClient.setQueryData(infiniteChatsQueryKey({ pinned: false }), {
    pages: [page],
    pageParams: [1],
  });
  const listChats = vi.spyOn(chatService, 'listChats').mockReturnValue(new Promise(() => {}));
  renderHook(() => useInfiniteChatsQuery({ pinned: false, enabled: useLaunchSettled() }), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  evictThread(queryClient, { kind: 'chat', id: 'A' });
  expect(listChats).not.toHaveBeenCalled();

  act(() => useLaunchGateStore.getState().release());
  expect(listChats).toHaveBeenCalledTimes(1);
});

it.each([
  { name: 'useUploadLimits', useHook: () => useUploadLimits(LOCAL_MACHINE_ID) },
  {
    name: 'useMachineCapability',
    useHook: () => useMachineCapability(LOCAL_MACHINE_ID, 'chat_archive'),
  },
  { name: 'useOutsideFilesSupport', useHook: () => useOutsideFilesSupport(LOCAL_MACHINE_ID) },
])('$name requests /instance only once the launch settles', ({ useHook }) => {
  const getInstance = vi
    .spyOn(instanceService, 'getInstance')
    .mockReturnValue(new Promise(() => {}));
  renderHook<unknown, unknown>(useHook, { wrapper });
  expect(getInstance).not.toHaveBeenCalled();

  act(() => useLaunchGateStore.getState().release());
  expect(getInstance).toHaveBeenCalledTimes(1);
});
