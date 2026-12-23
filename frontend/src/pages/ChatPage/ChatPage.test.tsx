// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useUIStore } from '@/store/uiStore';
import type { Chat } from '@/types/chat.types';
import { HEADER_TIMEOUT, NotFoundError, ServiceError } from '@/types/errors.types';
import { ChatPage } from './ChatPage';

const chatData = vi.hoisted(() => ({
  currentChat: undefined as Chat | undefined,
  splitErrors: {} as Record<string, Error>,
}));
const viewport = vi.hoisted(() => ({ isMobile: false }));
const markChatViewed = vi.hoisted(() => vi.fn(() => Promise.resolve()));
const fetches = vi.hoisted(() => ({ files: vi.fn(), resources: vi.fn() }));

vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/hooks/useCommandMenu', () => ({ useCommandMenu: () => {} }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => viewport.isMobile }));
vi.mock('@/hooks/useChatData', () => ({
  useChatData: () => ({
    currentChat: chatData.currentChat,
    chatError: null,
    fetchedMessages: [],
    hasFetchedMessages: true,
    messagesQuery: {},
  }),
}));
vi.mock('@/hooks/queries/useChatQueries', () => ({
  useChatQuery: (id: string | undefined) => ({
    data: undefined,
    error: id ? (chatData.splitErrors[id] ?? null) : null,
  }),
  markChatViewed,
}));
vi.mock('@/hooks/useSandboxFiles', () => ({
  useSandboxFiles: (_chat: unknown, _chatId: unknown, enabled: boolean) => {
    fetches.files(enabled);
    return { fileStructure: [], refetchFilesMetadata: () => {} };
  },
}));
vi.mock('@/hooks/queries/useWorkspaceQueries', () => ({
  useWorkspacesList: () => [],
  useWorkspaceResourcesQuery: (_machineId: unknown, _workspaceId: unknown, enabled: boolean) => {
    fetches.resources(enabled);
    return { data: undefined };
  },
}));
vi.mock('@/hooks/queries/useSettingsQueries', () => ({
  useSettingsForChatQuery: () => ({ data: undefined }),
}));
vi.mock('@/contexts/ChatContext', () => ({
  ChatProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/chat/chat-window/ChatSessionOrchestrator', () => ({
  ChatSessionOrchestrator: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/chat/chat-window/Chat', () => ({ Chat: () => null }));
vi.mock('@/components/chat/session-panel/SessionPanel', () => ({ SessionPanel: () => null }));
vi.mock('@/components/layout/WorkspaceSurface/WorkspaceSurface', () => ({
  WorkspaceSurface: () => null,
  WorkspaceTile: () => null,
}));

let navigate: NavigateFunction = () => {};

function CaptureNavigate() {
  navigate = useNavigate();
  return null;
}

describe('ChatPage split panes', () => {
  beforeEach(() => {
    useUIStore.setState({
      openTabs: ['agent:primary'],
      visibleLayout: [['agent:primary']],
      splitChatIds: [],
      layoutsByChat: {},
      currentWorkspaceChatId: null,
      chatTabs: [],
    });
  });

  afterEach(() => {
    chatData.splitErrors = {};
    useUIStore.getState().resetWorkspace();
  });

  it('promotes the first split when the primary pane closes, keeping the rest in order', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat/primary-chat']}>
          <CaptureNavigate />
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    act(() => {
      useUIStore.getState().openChatInSplit('split-a');
      useUIStore.getState().openChatInSplit('split-b');
      useUIStore.getState().openChatInSplit('split-c');
      useUIStore.getState().toggleView('diff', true, 'agent:split-2');
      useUIStore.getState().focusTile('agent:split-3');
    });

    act(() => {
      useUIStore.getState().promoteFirstSplit();
      navigate('/chat/split-a');
    });

    const ui = useUIStore.getState();
    expect(ui.currentWorkspaceChatId).toBe('split-a');
    expect(ui.splitChatIds).toEqual(['split-b', 'split-c']);
    expect(ui.visibleLayout).toEqual([
      ['agent:primary'],
      ['agent:split-1', 'diff:split-1', 'agent:split-2'],
    ]);
    expect(ui.focusedTile).toBe('agent:split-2');
    expect(ui.activeAgentTile).toBe('agent:split-2');
  });

  it('closes a split whose chat is gone and keeps one whose read failed', () => {
    chatData.splitErrors = {
      'split-a': new ServiceError('timed out', HEADER_TIMEOUT),
      'split-b': new NotFoundError('Chat not found'),
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat/primary-chat']}>
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    act(() => {
      useUIStore.getState().openChatInSplit('split-a');
      useUIStore.getState().openChatInSplit('split-b');
    });
    expect(useUIStore.getState().splitChatIds).toEqual(['split-a']);
  });

  it('keeps the promoted chat jumps through the route change', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat/primary-chat']}>
          <CaptureNavigate />
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    act(() => {
      useUIStore.getState().openChatInSplit('split-a');
      useUIStore.getState().openChatInSplit('split-b');
      useUIStore.getState().openUrlInBrowser('split-a', 'https://example.com/');
      useUIStore.getState().openFileInEditor('a.ts', 'split-a', undefined, true);
    });

    act(() => {
      useUIStore.getState().promoteFirstSplit();
      navigate('/chat/split-a');
    });

    const ui = useUIStore.getState();
    expect(ui.pendingBrowserUrl).toEqual({ chatId: 'split-a', url: 'https://example.com/' });
    expect(ui.pendingFileOpen?.chatId).toBe('split-a');
  });

  it('drops the jumps when navigating to an unrelated chat', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat/primary-chat']}>
          <CaptureNavigate />
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    act(() => {
      useUIStore.getState().openChatInSplit('split-a');
      useUIStore.getState().openUrlInBrowser('split-a', 'https://example.com/');
      useUIStore.getState().openFileInEditor('a.ts', 'split-a', undefined, true);
    });

    act(() => navigate('/chat/other-chat'));

    const ui = useUIStore.getState();
    expect(ui.pendingBrowserUrl).toBeNull();
    expect(ui.pendingFileOpen).toBeNull();
  });
});

describe('ChatPage opening an archived chat', () => {
  const activeChat = { id: 'recorded' } as Chat;
  const archivedChat = { ...activeChat, archived_at: '2026-12-01T00:00:00Z' };

  const page = () => (
    <Routes>
      <Route path="/" element={<p>root</p>} />
      <Route path="/chat/:chatId" element={<ChatPage />} />
    </Routes>
  );
  const renderChat = (state: { restored: true } | null) => {
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={[{ pathname: '/chat/recorded', state }]}>
          {children}
        </MemoryRouter>
      </QueryClientProvider>
    );
    return render(page(), { wrapper });
  };

  afterEach(() => {
    chatData.currentChat = undefined;
    useUIStore.getState().resetWorkspace();
  });

  it('goes to / when a restored chat first answers archived', () => {
    const { rerender } = renderChat({ restored: true });
    expect(screen.queryByText('root')).toBeNull();

    chatData.currentChat = archivedChat;
    rerender(page());

    expect(screen.getByText('root')).toBeTruthy();
  });

  it.each([
    { answer: 'active', chat: activeChat, marked: true },
    { answer: 'archived', chat: archivedChat, marked: false },
  ])('marks a restored chat read when it answers $answer: $marked', ({ chat, marked }) => {
    markChatViewed.mockClear();
    const { rerender } = renderChat({ restored: true });
    chatData.currentChat = chat;
    rerender(page());

    expect(markChatViewed.mock.calls.length > 0).toBe(marked);
  });

  it('stays on an archived chat opened directly', () => {
    markChatViewed.mockClear();
    chatData.currentChat = archivedChat;
    renderChat(null);

    expect(screen.queryByText('root')).toBeNull();
    expect(markChatViewed).toHaveBeenCalled();
  });

  it('stays on a restored chat archived after its first answer', () => {
    chatData.currentChat = activeChat;
    const { rerender } = renderChat({ restored: true });

    chatData.currentChat = archivedChat;
    rerender(page());

    expect(screen.queryByText('root')).toBeNull();
  });
});

describe('ChatPage on a phone', () => {
  beforeEach(() => {
    viewport.isMobile = true;
  });
  afterEach(() => {
    viewport.isMobile = false;
    useUIStore.setState({ subThreadDialogOpen: false });
    useUIStore.getState().resetWorkspace();
  });

  it('fetches the slash commands only while the sub-thread dialog is open', () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat/recorded']}>
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(fetches.resources).toHaveBeenLastCalledWith(false);

    act(() => useUIStore.getState().setSubThreadDialogOpen(true));

    expect(fetches.resources).toHaveBeenLastCalledWith(true);
    expect(fetches.files).toHaveBeenLastCalledWith(false);
  });
});
