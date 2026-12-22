import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { chatService } from '@/services/chatService';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { subscribeChatEvents } from '@/hooks/chatEventSync';

export function useChatEvents(options?: { enabled?: boolean }) {
  const enabled = options?.enabled ?? true;
  const queryClient = useQueryClient();

  useEffect(() => {
    if (!enabled) return;

    return subscribeChatEvents(queryClient, {
      machineId: LOCAL_MACHINE_ID,
      logContext: 'useChatEvents',
      createSource: () => chatService.createChatEventsSource(LOCAL_MACHINE_ID),
      getActiveStreams: () => chatService.getActiveStreams(LOCAL_MACHINE_ID),
      claim: () => true,
      resyncOnOpen: false,
    });
  }, [enabled, queryClient]);
}
