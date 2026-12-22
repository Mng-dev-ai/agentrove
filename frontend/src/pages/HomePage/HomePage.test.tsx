// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { ServiceError } from '@/services/base/ServiceError';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { workspaceService } from '@/services/workspaceService';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import { HomePage } from './HomePage';

vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/components/ui/command-menu/CommandMenu', () => ({ CommandMenu: () => null }));
vi.mock('@/hooks/useCommandMenu', () => ({ useCommandMenu: () => {} }));

function OpenedThread() {
  const { pathname, state } = useLocation();
  return <p>{`${pathname} ${JSON.stringify(state)}`}</p>;
}

afterEach(() => {
  vi.restoreAllMocks();
  useUIStore.setState({ lastThread: null });
  useLaunchGateStore.setState({ settled: true });
});

it.each([
  { kind: 'chat' as const, path: '/chat/recorded' },
  { kind: 'channel' as const, path: '/channels/recorded' },
])('opens the recorded $kind without requesting its detail', async ({ kind, path }) => {
  const unanswered = () => new Promise<never>(() => {});
  const getChat = vi.spyOn(chatService, 'getChat').mockImplementation(unanswered);
  const getChannel = vi.spyOn(channelService, 'getChannel').mockImplementation(unanswered);
  vi.spyOn(chatService, 'listChats').mockImplementation(unanswered);
  vi.spyOn(channelService, 'listChannels').mockImplementation(unanswered);
  vi.spyOn(workspaceService, 'listWorkspaces').mockImplementation(unanswered);
  useUIStore.setState({ lastThread: { kind, id: 'recorded' } });

  await act(async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <Routes>
            <Route path="/" element={<HomePage />} />
            <Route path="*" element={<OpenedThread />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });

  expect(screen.getByText(`${path} {"restored":true}`)).toBeTruthy();
  expect(getChat).not.toHaveBeenCalled();
  expect(getChannel).not.toHaveBeenCalled();
});

it('shows no empty state when the recorded chat answers 404 while the launch is held', async () => {
  useLaunchGateStore.setState({ settled: false });
  useUIStore.setState({ lastThread: { kind: 'chat', id: 'recorded' } });
  const client = new QueryClient();
  await client.prefetchQuery({
    queryKey: queryKeys.chat('recorded'),
    queryFn: () => Promise.reject(new ServiceError('Chat not found', undefined, undefined, 404)),
  });

  await act(async () => {
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <HomePage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });

  expect(useUIStore.getState().lastThread).toBeNull();
  expect(screen.queryByText('No threads yet')).toBeNull();
});
