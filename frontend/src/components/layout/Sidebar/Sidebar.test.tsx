// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { infiniteChatsQueryKey } from '@/hooks/queries/useChatQueries';
import { queryClient } from '@/lib/queryClient';
import { authService } from '@/services/authService';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { modelService } from '@/services/modelService';
import { useAuthStore } from '@/store/authStore';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import { Sidebar } from './Sidebar';

const unanswered = () => new Promise<never>(() => {});
const page = { items: [], page: 1, pages: 1, per_page: 25, total: 0 };

beforeEach(() => {
  useAuthStore.setState({ isAuthenticated: true });
  useLaunchGateStore.setState({ settled: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
  useAuthStore.setState({ isAuthenticated: false });
  useLaunchGateStore.setState({ settled: true });
});

async function renderSidebar() {
  vi.spyOn(authService, 'getCurrentUser').mockImplementation(unanswered);
  const getModels = vi.spyOn(modelService, 'getModels').mockImplementation(unanswered);
  const listChannels = vi.spyOn(channelService, 'listChannels').mockResolvedValue([]);
  const listChats = vi.spyOn(chatService, 'listChats').mockResolvedValue(page);
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <Sidebar workspaces={[]} selectedChatId={null} onChatSelect={() => {}} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  return { getModels, listChannels, listChats };
}

it.each([
  { sidebar: 'open', heldLists: 2, heldChannels: 1 },
  { sidebar: 'closed', heldLists: 0, heldChannels: 0 },
])('$sidebar at launch, requests each list once and the models after release', async (row) => {
  useUIStore.setState({ sidebarOpen: row.sidebar === 'open' });
  const { getModels, listChannels, listChats } = await renderSidebar();
  expect(listChats).toHaveBeenCalledTimes(row.heldLists);
  expect(listChannels).toHaveBeenCalledTimes(row.heldChannels);
  expect(getModels).not.toHaveBeenCalled();

  await act(async () => useLaunchGateStore.getState().release());
  expect(listChats).toHaveBeenCalledTimes(2);
  expect(listChannels).toHaveBeenCalledTimes(1);
  expect(getModels).toHaveBeenCalledTimes(1);
});

it.each([
  { sidebar: 'closed after the lists loaded', sidebarOpen: true, heldLists: 2 },
  { sidebar: 'never open', sidebarOpen: false, heldLists: 0 },
])('$sidebar, requests each restored list once by release', async (row) => {
  for (const pinned of [true, false]) {
    queryClient.setQueryData(infiniteChatsQueryKey({ pinned }), { pages: [page], pageParams: [1] });
  }
  useUIStore.setState({ sidebarOpen: row.sidebarOpen });
  const { listChats } = await renderSidebar();
  await act(async () => useUIStore.setState({ sidebarOpen: false }));
  expect(listChats).toHaveBeenCalledTimes(row.heldLists);

  await act(async () => useLaunchGateStore.getState().release());
  expect(listChats).toHaveBeenCalledTimes(2);
});
