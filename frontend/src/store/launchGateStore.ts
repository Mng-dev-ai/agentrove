import { matchPath } from 'react-router-dom';
import { create } from 'zustand';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { isMobileViewport } from '@/hooks/useIsMobile';
import { queryClient } from '@/lib/queryClient';
import { chatMachineId } from '@/store/machineOrigin';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { isMobileApp } from '@/utils/platform';

const MAX_HOLD_MS = 4000;

function findLaunchChatId(): string | null {
  const { pathname } = window.location;
  const routedChatId = matchPath('/chat/:chatId', pathname)?.params.chatId;
  if (routedChatId) return routedChatId;
  const { lastThread } = useUIStore.getState();
  return pathname === '/' && lastThread?.kind === 'chat' ? lastThread.id : null;
}

export const launchChatId = findLaunchChatId();

interface LaunchGateState {
  // False while a launch into a chat waits for that chat's detail and first messages page
  settled: boolean;
  release: () => void;
}

export const useLaunchGateStore = create<LaunchGateState>((set, get) => ({
  settled:
    !launchChatId ||
    chatMachineId(launchChatId) !== LOCAL_MACHINE_ID ||
    (useUIStore.getState().sidebarOpen && (isMobileViewport() || isMobileApp())),
  release: () => {
    if (get().settled) return;
    // Lists enabled after mount refetch only when stale, whatever their refetchOnMount. Only
    // `promise` tells a list fetched since launch from a restored snapshot or a cache patch
    void queryClient.invalidateQueries({
      queryKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID),
      predicate: ({ promise }) => !promise,
      refetchType: 'none',
    });
    set({ settled: true });
  },
}));

if (!useLaunchGateStore.getState().settled) {
  const unsubscribe = useUIStore.subscribe((state, previous) => {
    const opensSidebar = state.sidebarOpen && !previous.sidebarOpen;
    if (opensSidebar || state.commandMenuOpen) useLaunchGateStore.getState().release();
    if (useLaunchGateStore.getState().settled) unsubscribe();
  });
}

export const useLaunchSettled = (): boolean => useLaunchGateStore((state) => state.settled);

export const useSidebarDataEnabled = (): boolean => {
  const launchSettled = useLaunchSettled();
  const sidebarOpen = useUIStore((state) => state.sidebarOpen);
  return launchSettled || sidebarOpen;
};

export function releaseLaunchGateAfter(reads: Promise<unknown>): () => void {
  const { release } = useLaunchGateStore.getState();
  const timer = setTimeout(release, MAX_HOLD_MS);
  void reads.then(release);
  return () => clearTimeout(timer);
}
