// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import type { Chat } from '@/types/chat.types';
import type { TileId } from '@/types/ui.types';
import { ChatPage } from './ChatPage';

const chatData = vi.hoisted(() => ({ currentChat: undefined as Chat | undefined }));
const viewport = vi.hoisted(() => ({ isMobile: false, isMobileApp: false }));
const fetches = vi.hoisted(() => ({ files: vi.fn(), resources: vi.fn(), workspaces: vi.fn() }));

vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/hooks/useCommandMenu', () => ({ useCommandMenu: () => {} }));
vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => viewport.isMobile }));
vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobileApp: () => viewport.isMobileApp,
}));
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
  useChatQuery: () => ({ data: undefined, isError: false }),
  markChatViewed: () => Promise.resolve(),
}));
vi.mock('@/hooks/useSandboxFiles', () => ({
  useSandboxFiles: (_chat: unknown, _chatId: unknown, enabled: boolean) => {
    fetches.files(enabled);
    return { fileStructure: [], refetchFilesMetadata: () => {} };
  },
}));
vi.mock('@/hooks/queries/useWorkspaceQueries', () => ({
  useWorkspacesList: ({ enabled }: { enabled: boolean }) => {
    fetches.workspaces(enabled);
    return [];
  },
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
  WorkspaceSurface: ({
    renderView,
  }: {
    renderView: (tile: TileId, visible: boolean) => ReactNode;
  }) => (
    <>
      {renderView('agent:split-1', false)}
      {renderView('agent:split-2', false)}
    </>
  ),
  WorkspaceTile: ({ agent }: { agent: ReactNode }) => agent,
}));
vi.mock('@/components/chat/chat-window/AgentPane', () => ({
  AgentPane: ({ chatId }: { chatId: string }) => <p>pane {chatId}</p>,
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

  it('stays on an archived chat opened directly', () => {
    chatData.currentChat = archivedChat;
    renderChat(null);

    expect(screen.queryByText('root')).toBeNull();
  });

  it('stays on a restored chat archived after its first answer', () => {
    chatData.currentChat = activeChat;
    const { rerender } = renderChat({ restored: true });

    chatData.currentChat = archivedChat;
    rerender(page());

    expect(screen.queryByText('root')).toBeNull();
  });
});

describe('ChatPage launch data', () => {
  afterEach(() => {
    viewport.isMobile = false;
    viewport.isMobileApp = false;
    useLaunchGateStore.setState({ settled: true });
    useUIStore.setState({ subThreadDialogOpen: false });
    useUIStore.getState().resetWorkspace();
  });

  const renderPage = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter initialEntries={['/chat/recorded']}>
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

  it.each([true, false])('fetches the sidebar workspaces while held: %s', (sidebarOpen) => {
    useLaunchGateStore.setState({ settled: false });
    useUIStore.setState({ sidebarOpen });
    renderPage();
    expect(fetches.workspaces).toHaveBeenLastCalledWith(sidebarOpen);
  });

  it.each([
    { width: 'phone', isMobile: true },
    { width: 'desktop', isMobile: false },
  ])('fetches slash commands on $width only for the sub-thread dialog', ({ isMobile }) => {
    viewport.isMobile = isMobile;
    renderPage();
    expect(fetches.resources).toHaveBeenLastCalledWith(false);

    act(() => useUIStore.getState().setSubThreadDialogOpen(true));

    expect(fetches.resources).toHaveBeenLastCalledWith(true);
    expect(fetches.files).toHaveBeenLastCalledWith(false);
  });

  it('fetches slash commands in the iOS app at desktop width on release, not for the dialog', () => {
    viewport.isMobileApp = true;
    useLaunchGateStore.setState({ settled: false });
    renderPage();
    act(() => useUIStore.getState().setSubThreadDialogOpen(true));
    expect(fetches.resources).toHaveBeenLastCalledWith(false);

    act(() => useLaunchGateStore.getState().release());
    expect(fetches.resources).toHaveBeenLastCalledWith(true);
  });

  it.each([
    { panels: 'both panels open', panelChatIds: ['hosted', 'off-screen'], heldPanes: ['hosted'] },
    { panels: 'no panel open', panelChatIds: [], heldPanes: [] },
  ])('with $panels, mounts hidden split panes $heldPanes while held', (row) => {
    useLaunchGateStore.setState({ settled: false });
    useUIStore.setState({
      currentWorkspaceChatId: 'recorded',
      splitChatIds: ['hosted', 'off-screen'],
      splitSessionPanelChatIds: row.panelChatIds,
      openTabs: ['agent:primary', 'agent:split-1', 'editor:split-1', 'agent:split-2'],
      visibleLayout: [['agent:primary', 'editor:split-1']],
    });
    renderPage();
    const mountedPanes = () => screen.queryAllByText(/^pane/).map((pane) => pane.textContent);
    expect(mountedPanes()).toEqual(row.heldPanes.map((id) => `pane ${id}`));

    act(() => useLaunchGateStore.getState().release());
    expect(mountedPanes()).toEqual(['pane hosted', 'pane off-screen']);
  });
});
