import { useCallback, useEffect, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Sidebar } from '@/components/layout/Sidebar/Sidebar';
import { useLayoutSidebar } from '@/components/layout/Layout/layoutState';
import {
  WorkspaceSurface,
  WorkspaceTile,
} from '@/components/layout/WorkspaceSurface/WorkspaceSurface';
import { ChatProvider } from '@/contexts/ChatContext';
import { useCommandMenu } from '@/hooks/useCommandMenu';
import { ChannelView } from '@/components/channels/ChannelView';
import { SessionPanel } from '@/components/chat/session-panel/SessionPanel';
import { LoadingScreen } from '@/components/ui/LoadingScreen/LoadingScreen';
import { useChannelQuery } from '@/hooks/queries/useChannelQueries';
import { useChatQuery } from '@/hooks/queries/useChatQueries';
import { useSandboxFiles } from '@/hooks/useSandboxFiles';
import { useChatStore } from '@/store/chatStore';
import { useUIStore } from '@/store/uiStore';
import { useWorkspacesList } from '@/hooks/queries/useWorkspaceQueries';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { channelMachineId } from '@/store/machineOrigin';
import { useOnlineRemoteMachineIds } from '@/store/machineStore';
import { evictThread } from '@/hooks/queries/chatListCache';
import { isNotFoundError } from '@/pages/HomePage/rootTarget';
import type { Channel } from '@/types/channel.types';
import type { TileId } from '@/types/ui.types';
import type { Workspace } from '@/types/workspace.types';

function ChannelWorkspace({
  channel,
  workspace,
}: {
  channel: Channel;
  workspace: Workspace | undefined;
}) {
  const workspaceChatId = channel.anchor_chat_id;
  const { data: workspaceChat } = useChatQuery(workspaceChatId);
  const { fileStructure } = useSandboxFiles(workspaceChat, workspaceChatId);
  const isWorkspaceLoaded = useUIStore((s) => s.currentWorkspaceChatId === channel.id);

  // Chat-scoped git actions (commit, PR, branch) resolve the channel's worktree through it.
  useEffect(() => {
    useChatStore.getState().setCurrentChat(workspaceChat ?? null);
    return () => useChatStore.getState().setCurrentChat(null);
  }, [workspaceChat]);

  const renderView = useCallback(
    (tileId: TileId, isVisible: boolean): ReactNode => (
      <WorkspaceTile
        tileId={tileId}
        isVisible={isVisible}
        chatId={workspaceChatId}
        chat={workspaceChat}
        header={null}
        agent={<ChannelView key={channel.id} channel={channel} />}
      />
    ),
    [channel, workspaceChatId, workspaceChat],
  );

  return (
    // File links, open-in-editor and the command menu resolve against the shared workspace.
    <ChatProvider
      chatId={workspaceChatId}
      sandboxId={workspaceChat?.sandbox_id}
      worktreeCwd={workspaceChat?.worktree_cwd ?? undefined}
      fileStructure={fileStructure}
    >
      {isWorkspaceLoaded && (
        <WorkspaceSurface
          renderView={renderView}
          sessionPanel={
            workspaceChat ? (
              <SessionPanel chat={workspaceChat} workspace={workspace} channel={channel} />
            ) : null
          }
        />
      )}
    </ChatProvider>
  );
}

export function ChannelPage() {
  const { channelId } = useParams();
  const navigate = useNavigate();
  useCommandMenu();

  // Split chats are chat-only; each channel keeps its own view layout.
  useLayoutEffect(() => {
    if (!channelId) return;
    const ui = useUIStore.getState();
    ui.closeSplitChat();
    ui.loadWorkspace(channelId);
    ui.setMountedSurface(channelId);
    useUIStore.setState({ pendingBrowserUrl: null });
    ui.setLastThread({ kind: 'channel', id: channelId });
    return () => {
      const ui = useUIStore.getState();
      ui.stashWorkspace();
      ui.setMountedSurface(null);
      useUIStore.setState({ pendingBrowserUrl: null });
    };
  }, [channelId]);

  const workspaces = useWorkspacesList();
  const { data: channel, error } = useChannelQuery(channelId);
  const channelMachine = channelMachineId(channelId);
  const channelWorkspaces = useWorkspacesList({ machineId: channelMachine });
  const onlineMachineIds = useOnlineRemoteMachineIds();
  const queryClient = useQueryClient();
  const isChannelGone = isNotFoundError(error);

  // Evicted from the lists before /, so / can't offer it again while they are stale
  useEffect(() => {
    if (!isChannelGone || !channelId) return;
    evictThread(queryClient, { kind: 'channel', id: channelId });
    navigate('/', { replace: true });
  }, [isChannelGone, channelId, queryClient, navigate]);

  useEffect(() => {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.channel(channelId),
      predicate: (query) => query.state.status === 'error',
    });
  }, [channelId, channelMachine, onlineMachineIds, queryClient]);

  const sidebarContent = useMemo(
    () => (
      <Sidebar
        workspaces={workspaces}
        selectedChatId={null}
        selectedChannelId={channelId ?? null}
        selectedChatWorkspaceId={channel?.workspace_id}
        onChatSelect={(chatId) => navigate(`/chat/${chatId}`)}
      />
    ),
    [workspaces, channelId, channel?.workspace_id, navigate],
  );

  useLayoutSidebar(sidebarContent);

  if (!channelId) return <Navigate to="/" />;
  if (!channel) return <LoadingScreen />;

  return (
    <ChannelWorkspace
      channel={channel}
      workspace={channelWorkspaces.find((w) => w.id === channel.workspace_id)}
    />
  );
}
