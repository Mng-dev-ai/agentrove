import { matchPath } from 'react-router-dom';
import { create } from 'zustand';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { chatMachineId } from '@/store/machineOrigin';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { LastThread } from '@/types/ui.types';

const MAX_HOLD_MS = 4000;

function findLaunchThread(): LastThread | null {
  const { pathname } = window.location;
  const chatId = matchPath('/chat/:chatId', pathname)?.params.chatId;
  if (chatId) return { kind: 'chat', id: chatId };
  const channelId = matchPath('/channels/:channelId', pathname)?.params.channelId;
  if (channelId) return { kind: 'channel', id: channelId };
  return pathname === '/' ? useUIStore.getState().lastThread : null;
}

const launchThread = findLaunchThread();
export const launchChatId = launchThread?.kind === 'chat' ? launchThread.id : null;
export const launchChannelId = launchThread?.kind === 'channel' ? launchThread.id : null;

interface LaunchGateState {
  // False while a launch into a chat waits for that chat's detail and first messages page
  settled: boolean;
  release: () => void;
}

export const useLaunchGateStore = create<LaunchGateState>((set, get) => ({
  settled:
    !launchChatId ||
    chatMachineId(launchChatId) !== LOCAL_MACHINE_ID ||
    useUIStore.getState().sidebarOpen,
  release: () => {
    if (get().settled) return;
    // Lists enabled after mount refetch only when stale, whatever their refetchOnMount
    void queryClient.invalidateQueries({
      queryKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID),
    });
    set({ settled: true });
  },
}));

if (!useLaunchGateStore.getState().settled) {
  const unsubscribe = useUIStore.subscribe(({ sidebarOpen, commandMenuOpen }) => {
    if (sidebarOpen || commandMenuOpen) useLaunchGateStore.getState().release();
    if (useLaunchGateStore.getState().settled) unsubscribe();
  });
}

export const useLaunchSettled = (): boolean => useLaunchGateStore((state) => state.settled);

export function releaseLaunchGateAfter(reads: Promise<unknown>): () => void {
  const { release } = useLaunchGateStore.getState();
  const timer = setTimeout(release, MAX_HOLD_MS);
  void reads.then(release);
  return () => clearTimeout(timer);
}
