// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { TitleBar } from './TitleBar';
import { inboxService } from '@/services/inboxService';
import { useAuthStore } from '@/store/authStore';
import { useUIStore } from '@/store/uiStore';
import type { Chat } from '@/types/chat.types';
import type { Channel } from '@/types/channel.types';

const CHAT = { id: 'c1', title: 'Fix the login redirect' } as Chat;
const CHANNEL = { id: 'ch1', name: 'general' } as Channel;

vi.mock('@/services/inboxService', () => ({ inboxService: { listInbox: vi.fn() } }));
vi.mock('@/hooks/queries/useChatQueries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useChatQuery: (chatId: string | undefined) => ({ data: chatId === CHAT.id ? CHAT : undefined }),
}));
vi.mock('@/hooks/queries/useChannelQueries', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useChannelQuery: (channelId: string | undefined) => ({
    data: channelId === CHANNEL.id ? CHANNEL : undefined,
  }),
}));

function renderBar(path: string, width: number) {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <TitleBar />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function paint(tile: 'agent:primary' | 'diff') {
  useUIStore.setState({
    openTabs: tile === 'diff' ? ['agent:primary', 'diff'] : ['agent:primary'],
    visibleLayout: [[tile]],
    focusedTile: tile,
    activeAgentTile: 'agent:primary',
    splitChatIds: [],
    mobileSessionPanelOpen: false,
  });
}

describe('TitleBar title area', () => {
  beforeEach(() => {
    useAuthStore.setState({ isAuthenticated: true });
    useUIStore.setState({ sidebarOpen: false });
    vi.mocked(inboxService.listInbox).mockResolvedValue({
      items: [],
      next_cursor: null,
      has_more: false,
      unread_count: 0,
    });
  });

  afterEach(() => vi.restoreAllMocks());

  it('shows the chat title and its menu on a phone conversation', () => {
    paint('agent:primary');
    renderBar('/chat/c1', 390);

    expect(screen.getByText(CHAT.title)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Chat menu' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back to conversation' })).toBeNull();
  });

  it('turns the title into the way back from a phone view', () => {
    paint('diff');
    renderBar('/chat/c1', 390);

    expect(screen.queryByRole('button', { name: 'Chat menu' })).toBeNull();
    const back = screen.getByRole('button', { name: 'Back to conversation' });
    expect(back.textContent).toBe(CHAT.title);

    fireEvent.click(back);

    expect(useUIStore.getState().visibleLayout).toEqual([['agent:primary']]);
    expect(screen.getByRole('button', { name: 'Chat menu' })).toBeTruthy();
  });

  it('leaves a desktop chat page to its pane header', () => {
    paint('diff');
    renderBar('/chat/c1', 1400);

    expect(screen.queryByRole('button', { name: 'Back to conversation' })).toBeNull();
    expect(document.querySelectorAll('[data-chat-menu-trigger]')).toHaveLength(1);
  });

  it('keeps the desktop channel header while a view shows', () => {
    paint('diff');
    renderBar('/channels/ch1', 1400);

    expect(screen.getByText('#general')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Channel menu' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back to conversation' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Chat menu' })).toBeNull();
  });
});
