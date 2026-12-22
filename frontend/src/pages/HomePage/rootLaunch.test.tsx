// @vitest-environment jsdom
import { useEffect, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelPage } from '@/pages/ChannelPage/ChannelPage';
import { ChatPage } from '@/pages/ChatPage/ChatPage';
import { ServiceError } from '@/services/base/ServiceError';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { settingsService } from '@/services/settingsService';
import { workspaceService } from '@/services/workspaceService';
import { useUIStore } from '@/store/uiStore';
import type { Chat } from '@/types/chat.types';
import { HomePage } from './HomePage';

vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/components/ui/command-menu/CommandMenu', () => ({ CommandMenu: () => null }));
vi.mock('@/components/chat/chat-window/ChatSessionOrchestrator', () => ({
  ChatSessionOrchestrator: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/chat/chat-window/Chat', () => ({ Chat: () => null }));
vi.mock('@/components/chat/session-panel/SessionPanel', () => ({ SessionPanel: () => null }));
vi.mock('@/components/channels/ChannelView', () => ({ ChannelView: () => null }));
vi.mock('@/components/layout/WorkspaceSurface/WorkspaceSurface', () => ({
  WorkspaceSurface: () => null,
  WorkspaceTile: () => null,
}));

const nextChat = { id: 'next', updated_at: '2026-12-01T00:00:00Z' } as Chat;
const recordedThreads = [
  { kind: 'chat' as const, deadPath: '/chat/dead' },
  { kind: 'channel' as const, deadPath: '/channels/dead' },
];

let visited: string[];

function RecordVisits() {
  const { key, pathname } = useLocation();
  useEffect(() => {
    visited.push(pathname);
  }, [key, pathname]);
  return null;
}

function launchAtRoot() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <RecordVisits />
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/chat/:chatId" element={<ChatPage />} />
          <Route path="/channels/:channelId" element={<ChannelPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 100)));

function listChats(chats: Chat[]) {
  vi.spyOn(chatService, 'listChats').mockImplementation(async (_machineId, params) => {
    const items = params?.pinned ? [] : chats;
    return { items, page: 1, per_page: 20, total: items.length, pages: 1 };
  });
}

describe('launching at / with a recorded thread that answers 404', () => {
  beforeEach(() => {
    visited = [];
    const notFound = () => new ServiceError('Not found', undefined, undefined, 404);
    vi.spyOn(chatService, 'getChat').mockImplementation(async (chatId) => {
      if (chatId === nextChat.id) return nextChat;
      throw notFound();
    });
    vi.spyOn(chatService, 'getMessages').mockImplementation(() => new Promise(() => {}));
    vi.spyOn(chatService, 'markChatViewed').mockResolvedValue(undefined);
    vi.spyOn(channelService, 'getChannel').mockImplementation(async () => {
      throw notFound();
    });
    vi.spyOn(channelService, 'listChannels').mockResolvedValue([]);
    vi.spyOn(settingsService, 'getSettings').mockImplementation(() => new Promise(() => {}));
    vi.spyOn(workspaceService, 'listWorkspaces').mockImplementation(() => new Promise(() => {}));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useUIStore.getState().resetWorkspace();
    useUIStore.setState({ lastThread: null });
  });

  it.each(recordedThreads)(
    'opens a dead $kind once, then the next thread',
    async ({ kind, deadPath }) => {
      listChats([nextChat]);
      useUIStore.setState({ lastThread: { kind, id: 'dead' } });
      launchAtRoot();

      await waitFor(() => expect(visited.at(-1)).toBe('/chat/next'));
      await settle();

      expect(visited).toEqual(['/', deadPath, '/', '/chat/next']);
    },
  );

  it.each(recordedThreads)(
    'opens a dead $kind once, then stays on the empty state',
    async ({ kind, deadPath }) => {
      listChats([]);
      useUIStore.setState({ lastThread: { kind, id: 'dead' } });
      launchAtRoot();

      expect(await screen.findByText('No threads yet')).toBeTruthy();
      await settle();

      expect(visited).toEqual(['/', deadPath, '/']);
      expect(screen.getByText('No threads yet')).toBeTruthy();
    },
  );
});
