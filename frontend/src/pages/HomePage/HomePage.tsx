import { useEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Navigate, useNavigate } from 'react-router-dom';
import { Sidebar } from '@/components/layout/Sidebar/Sidebar';
import { useLayoutSidebar } from '@/components/layout/Layout/layoutState';
import { Button } from '@/components/ui/primitives/Button/Button';
import { CommandMenu } from '@/components/ui/command-menu/CommandMenu';
import { ChatProvider } from '@/contexts/ChatContext';
import { useCommandMenu } from '@/hooks/useCommandMenu';
import { evictThread } from '@/hooks/queries/chatListCache';
import { useMachinesChannels } from '@/hooks/queries/useChannelQueries';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useSidebarChatLists } from '@/hooks/queries/useSidebarChatLists';
import { useWorkspacesList } from '@/hooks/queries/useWorkspaceQueries';
import { useLaunchSettled, useSidebarDataEnabled } from '@/store/launchGateStore';
import { useNewThreadStore } from '@/store/newThreadStore';
import { useUIStore } from '@/store/uiStore';
import { recordedThreadStatus, resolveRootTarget } from './rootTarget';
import styles from './HomePage.module.scss';

// Navigate navigates again whenever its state prop changes identity
const RESTORED_STATE = { restored: true };

export function HomePage() {
  const navigate = useNavigate();
  useCommandMenu();
  const launchSettled = useLaunchSettled();
  const workspaces = useWorkspacesList({ enabled: useSidebarDataEnabled() });
  const lastThread = useUIStore((state) => state.lastThread);
  const { pinnedChats, recentChats, isLoadingChats, isLoadingPinned } = useSidebarChatLists(
    workspaces,
    launchSettled,
  );
  const { machineChannels, isLoading: isLoadingChannels } = useMachinesChannels(launchSettled);
  const queryClient = useQueryClient();
  // Read, not observed: an observer would refetch a detail that answered 404, turning it back
  // to pending and reopening the gone thread
  const lastThreadStatus = lastThread
    ? recordedThreadStatus(
        queryClient.getQueryState<object>(
          lastThread.kind === 'chat'
            ? queryKeys.chat(lastThread.id)
            : queryKeys.channel(lastThread.id),
        ),
      )
    : 'gone';
  // A recorded thread that answers 404 leaves the lists too, so a stale list can't send the
  // user back to it after the fallback thread turns out to be gone as well
  useEffect(() => {
    if (lastThread && lastThreadStatus === 'gone') evictThread(queryClient, lastThread);
  }, [lastThread, lastThreadStatus, queryClient]);
  const target = resolveRootTarget({
    lastThread,
    lastThreadStatus,
    chats: [...pinnedChats, ...recentChats],
    channels: machineChannels.map(({ channel }) => channel),
    isLoadingThreads: !launchSettled || isLoadingChats || isLoadingPinned || isLoadingChannels,
  });

  const sidebarContent = useMemo(
    () => (
      <Sidebar
        workspaces={workspaces}
        selectedChatId={null}
        onChatSelect={(chatId) => navigate(`/chat/${chatId}`)}
      />
    ),
    [workspaces, navigate],
  );
  useLayoutSidebar(sidebarContent);

  if (target.kind === 'thread') {
    return (
      <Navigate to={target.path} replace state={target.restored ? RESTORED_STATE : undefined} />
    );
  }
  return (
    <>
      {target.kind === 'empty' && (
        <div className={styles.empty}>
          <h1 className={styles.title}>No threads yet</h1>
          <p className={styles.text}>
            Start a thread with one agent, or pick several to work on it together.
          </p>
          <Button onClick={() => useNewThreadStore.getState().open()}>New thread</Button>
        </div>
      )}
      <ChatProvider>
        <CommandMenu />
      </ChatProvider>
    </>
  );
}
