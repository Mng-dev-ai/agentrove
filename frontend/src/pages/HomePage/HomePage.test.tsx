// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { workspaceService } from '@/services/workspaceService';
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
