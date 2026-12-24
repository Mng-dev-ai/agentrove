import { useEffect, useLayoutEffect, useMemo, useCallback, useRef, ReactNode } from 'react';
import { useParams, Navigate, useLocation, useNavigate } from 'react-router-dom';
import { Sidebar } from '@/components/layout/Sidebar/Sidebar';
import { useLayoutSidebar } from '@/components/layout/Layout/layoutState';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import { useChatStore } from '@/store/chatStore';
import { useCommandMenu } from '@/hooks/useCommandMenu';
import { useActiveViews } from '@/hooks/useActiveViews';
import type { TileId, ViewType } from '@/types/ui.types';
import { agentTileFor, splitSlotOfTile, tileChatId } from '@/utils/tileHelpers';
import { Chat as ChatComponent } from '@/components/chat/chat-window/Chat';
import { ChatSessionOrchestrator } from '@/components/chat/chat-window/ChatSessionOrchestrator';
import { AgentPane } from '@/components/chat/chat-window/AgentPane';
import { useChatData } from '@/hooks/useChatData';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useChatQuery, markChatViewed } from '@/hooks/queries/useChatQueries';
import { useSandboxFiles } from '@/hooks/useSandboxFiles';
import { useWorkspacesList, useWorkspaceResourcesQuery } from '@/hooks/queries/useWorkspaceQueries';
import { useSettingsForChatQuery } from '@/hooks/queries/useSettingsQueries';
import { useChatMachineId } from '@/store/machineOrigin';
import { ChatProvider } from '@/contexts/ChatContext';
import { InTilePaneHeader } from '@/components/layout/PaneHeader/PaneHeader';
import { PaneSessionPanel } from '@/components/chat/session-panel/PaneSessionPanel';
import {
  WorkspaceSurface,
  WorkspaceTile,
} from '@/components/layout/WorkspaceSurface/WorkspaceSurface';
import { evictThread } from '@/hooks/queries/chatListCache';
import { isNotFoundError } from '@/pages/HomePage/rootTarget';
import { isChatRefused } from '@/types/errors.types';
import { readSavedChat } from '@/utils/savedChats';
import { SubThreadDialog } from './SubThreadDialog';

export function ChatPage() {
  const { chatId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  useCommandMenu();
  const subThreadDialogOpen = useUIStore((s) => s.subThreadDialogOpen);

  const activeViews = useActiveViews();
  const splitChatIds = useUIStore((s) => s.splitChatIds);
  const isMobile = useIsMobile();
  const launchSettled = useLaunchSettled();
  const isWorkspaceLoaded = useUIStore((s) => s.currentWorkspaceChatId === chatId);

  const { currentChat, chatError, fetchedMessages, hasFetchedMessages, threadRead, messagesQuery } =
    useChatData(chatId);

  // Evicted from the lists before /, so / can't offer it again while they are stale
  const queryClient = useQueryClient();
  // failureReason is set before the automatic retry
  const isCopyGone = threadRead.messagesUnconfirmed && isChatRefused(messagesQuery.failureReason);
  const isChatGone = isNotFoundError(chatError) || isCopyGone;
  useEffect(() => {
    if (!isChatGone || !chatId) return;
    evictThread(queryClient, { kind: 'chat', id: chatId });
    navigate('/', { replace: true });
  }, [isChatGone, chatId, queryClient, navigate]);

  // Only the first answer counts: archiving the open chat later must not close it
  const isRestored = (location.state as { restored?: boolean } | null)?.restored === true;
  const answeredChatIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentChat || answeredChatIdRef.current === currentChat.id) return;
    answeredChatIdRef.current = currentChat.id;
    if (isRestored && currentChat.archived_at) navigate('/', { replace: true });
  }, [currentChat, isRestored, navigate]);

  // Share AgentPane's chat-query cache; also close a split whose chat is gone.
  const splitQuery1 = useChatQuery(splitChatIds[0], {
    enabled: !!splitChatIds[0] && launchSettled,
  });
  const splitQuery2 = useChatQuery(splitChatIds[1], {
    enabled: !!splitChatIds[1] && launchSettled,
  });
  const splitQuery3 = useChatQuery(splitChatIds[2], {
    enabled: !!splitChatIds[2] && launchSettled,
  });
  const isSplit1Gone = isNotFoundError(splitQuery1.error);
  const isSplit2Gone = isNotFoundError(splitQuery2.error);
  const isSplit3Gone = isNotFoundError(splitQuery3.error);
  useEffect(() => {
    if (splitChatIds[0] && isSplit1Gone) {
      useUIStore.getState().closeSplitChat(splitChatIds[0]);
    } else if (splitChatIds[1] && isSplit2Gone) {
      useUIStore.getState().closeSplitChat(splitChatIds[1]);
    } else if (splitChatIds[2] && isSplit3Gone) {
      useUIStore.getState().closeSplitChat(splitChatIds[2]);
    }
  }, [splitChatIds, isSplit1Gone, isSplit2Gone, isSplit3Gone]);

  // Restore/stash per chat. Must run before split-rebuild below (else restore wipes it).
  const prevChatIdForResetRef = useRef(chatId);
  useLayoutEffect(() => {
    const ui = useUIStore.getState();
    const workspaceAlreadyLive = ui.currentWorkspaceChatId === chatId;
    if (chatId) {
      ui.loadWorkspaceForChat(chatId);
      ui.setLastThread({ kind: 'chat', id: chatId });
    }
    ui.setMountedSurface(chatId ?? null);
    // Promotion moves the workspace to this chat before navigating; its jumps belong here.
    if (!workspaceAlreadyLive) useUIStore.setState({ pendingBrowserUrl: null });
    if (prevChatIdForResetRef.current !== chatId) {
      prevChatIdForResetRef.current = chatId;
      if (chatId && ui.splitChatIds.includes(chatId)) {
        ui.closeSplitChat(chatId);
      }
      const pendingDiffMode = ui.pendingDiffMode?.chatId === chatId ? ui.pendingDiffMode : null;
      useUIStore.setState({
        pendingDiffMode,
        subThreadDialogOpen: false,
        createCommitDialogOpen: false,
        createPRDialogOpen: false,
        createBranchDialogOpen: false,
        // Don't inherit prior chat's jump or focus onto a same-id split tile.
        ...(workspaceAlreadyLive
          ? {}
          : {
              pendingFileOpen: null,
              focusedTile: null,
              activeAgentTile: 'agent:primary' as const,
            }),
      });
      if (pendingDiffMode) {
        ui.rebuildSplitLayout();
        ui.toggleView('diff', false);
      }
    }
    return () => {
      const ui = useUIStore.getState();
      ui.stashWorkspace();
      ui.setMountedSurface(null);
      if (ui.currentWorkspaceChatId === chatId) useUIStore.setState({ pendingBrowserUrl: null });
    };
  }, [chatId]);

  // Rebuild only if an agent tile is missing — keep compaction / full-screen layouts.
  useEffect(() => {
    if (!isWorkspaceLoaded) return;
    if (chatId && splitChatIds.includes(chatId)) {
      useUIStore.getState().closeSplitChat(chatId);
      return;
    }
    if (!isMobile && splitChatIds.length > 0) {
      const ui = useUIStore.getState();
      const expectedAgentTiles = ['agent:split-1', 'agent:split-2', 'agent:split-3'] as const;
      const isAgentTileMissing = splitChatIds.some(
        (_, index) => !ui.openTabs.includes(expectedAgentTiles[index]),
      );
      if (isAgentTileMissing) ui.rebuildSplitLayout();
    }
  }, [chatId, isMobile, splitChatIds, isWorkspaceLoaded]);

  // Marks seen (last_viewed_at + clears sidebar unread).
  const isUnopened =
    threadRead.messagesUnconfirmed || (isRestored && (!currentChat || !!currentChat.archived_at));
  useEffect(() => {
    if (chatId && !isUnopened) void markChatViewed(queryClient, chatId);
  }, [chatId, isUnopened, queryClient]);
  useEffect(() => {
    // Mobile keeps split ids but doesn't show panes — don't mark those seen.
    if (isMobile) return;
    const readMessages = (id: string) => queryClient.getQueryState(queryKeys.messages(id));
    // A split's pane may not have created its query yet
    const waitingIds = new Set(
      splitChatIds.filter((id) => {
        const messages = readMessages(id);
        return messages?.data ? messages.dataUpdatedAt === 0 : !!readSavedChat(id);
      }),
    );
    for (const splitChatId of splitChatIds) {
      if (!waitingIds.has(splitChatId)) void markChatViewed(queryClient, splitChatId);
    }
    if (waitingIds.size === 0) return;
    const unsubscribe = queryClient.getQueryCache().subscribe(() => {
      for (const id of waitingIds) {
        if (!readMessages(id)?.dataUpdatedAt) continue;
        // First: marking writes to the cache
        waitingIds.delete(id);
        if (waitingIds.size === 0) unsubscribe();
        void markChatViewed(queryClient, id);
      }
    });
    return unsubscribe;
  }, [splitChatIds, isMobile, queryClient]);

  const { fileStructure, refetchFilesMetadata } = useSandboxFiles(
    currentChat,
    chatId,
    launchSettled && !isMobile,
  );

  const worktreeCwd = currentChat?.worktree_cwd ?? undefined;

  const prevViewsRef = useRef<{
    views: ViewType[];
    chatId: string | undefined;
  }>({
    views: activeViews,
    chatId,
  });

  useEffect(() => {
    if (!currentChat?.sandbox_id || !isWorkspaceLoaded) return;

    const prev = prevViewsRef.current;
    prevViewsRef.current = { views: activeViews, chatId };

    if (
      prev.chatId === chatId &&
      activeViews.includes('editor') &&
      !prev.views.includes('editor')
    ) {
      refetchFilesMetadata();
    }
  }, [activeViews, chatId, isWorkspaceLoaded, currentChat?.sandbox_id, refetchFilesMetadata]);

  const workspaces = useWorkspacesList({ enabled: launchSettled });
  // Remote chats resolve personas against their machine's settings list.
  const { data: settings } = useSettingsForChatQuery(chatId, launchSettled);

  const { data: workspaceResources } = useWorkspaceResourcesQuery(
    useChatMachineId(chatId),
    currentChat?.workspace_id,
    launchSettled && !isMobile,
  );

  useEffect(() => {
    useChatStore.getState().setCurrentChat(currentChat || null);
  }, [currentChat]);

  // Channel member chats are only shown through their channel.
  const channelId = currentChat?.channel_id;
  useEffect(() => {
    if (!channelId || !chatId) return;
    useUIStore.getState().closeChatTab(chatId);
    navigate(`/channels/${channelId}`, { replace: true });
  }, [channelId, chatId, navigate]);

  const handleChatSelect = useCallback(
    (selectedChatId: string) => {
      navigate(`/chat/${selectedChatId}`);
    },
    [navigate],
  );

  const sidebarContent = useMemo(() => {
    return (
      <Sidebar
        workspaces={workspaces}
        selectedChatId={chatId || null}
        selectedChatWorkspaceId={currentChat?.workspace_id}
        selectedChatParentId={currentChat?.parent_chat_id}
        onChatSelect={handleChatSelect}
      />
    );
  }, [
    workspaces,
    chatId,
    currentChat?.workspace_id,
    currentChat?.parent_chat_id,
    handleChatSelect,
  ]);

  useLayoutSidebar(sidebarContent);

  const renderView = useCallback(
    (tileId: TileId, isVisible: boolean): ReactNode => {
      const slot = splitSlotOfTile(tileId);
      const paneChatId = tileChatId(tileId, splitChatIds, chatId);
      const paneChat = slot
        ? [splitQuery1.data, splitQuery2.data, splitQuery3.data][slot - 1]
        : currentChat;
      return (
        <WorkspaceTile
          tileId={tileId}
          isVisible={isVisible}
          chatId={paneChatId}
          chat={paneChat}
          header={
            isVisible && paneChatId && <InTilePaneHeader tileId={tileId} chatId={paneChatId} />
          }
          agent={
            tileId === 'agent:primary' ? (
              <>
                <ChatComponent />
                <PaneSessionPanel agentTile="agent:primary" chat={currentChat} />
              </>
            ) : (
              paneChatId &&
              (launchSettled || isVisible) && (
                <AgentPane key={paneChatId} chatId={paneChatId} agentTile={agentTileFor(tileId)} />
              )
            )
          }
        />
      );
    },
    [
      chatId,
      currentChat,
      splitChatIds,
      launchSettled,
      splitQuery1.data,
      splitQuery2.data,
      splitQuery3.data,
    ],
  );

  if (!chatId) return <Navigate to="/" />;
  if (channelId) return null;

  return (
    <ChatProvider
      chatId={chatId}
      sandboxId={currentChat?.sandbox_id}
      worktreeCwd={worktreeCwd}
      parentChatId={currentChat?.parent_chat_id ?? undefined}
      fileStructure={fileStructure}
      builtinSlashCommands={workspaceResources?.builtin_slash_commands}
      personas={settings?.personas}
    >
      <ChatSessionOrchestrator
        key={chatId}
        chatId={chatId}
        currentChat={currentChat}
        fetchedMessages={fetchedMessages}
        hasFetchedMessages={hasFetchedMessages}
        threadRead={threadRead}
        messagesQuery={messagesQuery}
      >
        {isWorkspaceLoaded && (
          <WorkspaceSurface renderView={renderView}>
            {subThreadDialogOpen && <SubThreadDialog />}
          </WorkspaceSurface>
        )}
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
}
