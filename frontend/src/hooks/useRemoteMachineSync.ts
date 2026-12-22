import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { chatService } from '@/services/chatService';
import {
  assignChatRecordsToMachine,
  assignChatsToMachine,
  channelMachineId,
  chatMachineId,
} from '@/store/machineOrigin';
import { subscribeChatEvents } from '@/hooks/chatEventSync';
import { registerActiveStreams } from '@/utils/activeStreams';
import { logger } from '@/utils/logger';
import type { ActiveStreamSnapshot } from '@/types/stream.types';

const syncedMachineIds = new Set<string>();

function getOwnedStreams(machineId: string): Promise<ActiveStreamSnapshot[]> {
  return chatService
    .getActiveStreams(machineId)
    .then((streams) => streams.filter((stream) => chatMachineId(stream.chat_id) === machineId));
}

export function useRemoteMachineSync(machineId: string): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    let cancelled = false;
    const resyncOnOpen = syncedMachineIds.has(machineId);
    syncedMachineIds.add(machineId);

    // A restart's resync on open reads the active streams itself.
    if (!resyncOnOpen) {
      getOwnedStreams(machineId)
        .then((active) => {
          if (cancelled) return;
          registerActiveStreams(active);
        })
        .catch((error) => {
          logger.error('Machine stream restoration failed', 'useRemoteMachineSync', error);
        });
    }

    const unsubscribe = subscribeChatEvents(queryClient, {
      machineId,
      logContext: 'useRemoteMachineSync',
      createSource: () => chatService.createChatEventsSource(machineId),
      getActiveStreams: () => getOwnedStreams(machineId),
      claim: (event) => {
        if (
          event.kind === 'channel_created' ||
          event.kind === 'channel_renamed' ||
          event.kind === 'slash_commands_updated'
        ) {
          return true;
        }
        if (event.kind === 'chat_created') {
          assignChatRecordsToMachine(machineId, [event.chat]);
          return chatMachineId(event.chat.id) === machineId;
        }
        if (
          event.kind === 'stream_started' ||
          event.kind === 'chat_archived' ||
          event.kind === 'chat_unarchived'
        ) {
          assignChatsToMachine(machineId, [event.chat_id]);
        }
        // A member chat may be unassigned, and chatMachineId then falls back to local.
        if (event.kind === 'pane_requested' && event.channel_id) {
          return channelMachineId(event.channel_id) === machineId;
        }
        return chatMachineId(event.chat_id) === machineId;
      },
      resyncOnOpen,
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [machineId, queryClient]);
}
