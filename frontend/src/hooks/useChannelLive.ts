import { useCallback, useEffect, useRef, useState } from 'react';
import { markChannelViewed } from '@/hooks/queries/useChannelQueries';
import { MESSAGE_PAGE_SIZE } from '@/hooks/queries/useChatQueries';
import { cachedMachineCapability } from '@/hooks/queries/useMachineQueries';
import { resolveChannelClient } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { channelService } from '@/services/channelService';
import '@/services/streamService';
import { streamConnection } from '@/services/streamConnection';
import { useChannelStore } from '@/store/channelStore';
import { useChannelTurnStore } from '@/store/channelTurnStore';
import { channelMachineId } from '@/store/machineOrigin';
import { useChannelQueueStore } from '@/store/messageQueueStore';
import type { ChannelMember } from '@/types/channel.types';
import { logger } from '@/utils/logger';

const RETRY_BASE_DELAY_MS = 1000;
const RETRY_MAX_DELAY_MS = 30000;

// Streaming messages don't change seq, so resume just before the oldest one still open.
function catchUpPage(channelId: string) {
  const slice = useChannelStore.getState().channels[channelId];
  if (!slice?.synced) return { limit: MESSAGE_PAGE_SIZE };
  const streamingSeqs = Object.values(slice.messages)
    .filter((message) => message.status === 'streaming')
    .map((message) => message.seq);
  return {
    after_seq: Math.max(0, Math.min(slice.syncedSeq, ...streamingSeqs.map((seq) => seq - 1))),
  };
}

async function recoverTurns(channelId: string, generation: number, isCancelled: () => boolean) {
  const accepted = useChannelStore.getState().activity[channelId];
  if (!accepted) return;
  const withTurn = new Set(
    Object.values(useChannelTurnStore.getState().turns)
      .filter((turn) => turn.channelId === channelId)
      .map((turn) => turn.memberId),
  );
  const memberIds = accepted.member_ids.filter((memberId) => !withTurn.has(memberId));
  const hasTurnRoute =
    cachedMachineCapability(queryClient, channelMachineId(channelId), 'channel_member_turn') !==
    false;
  const messages = await Promise.all(
    memberIds.map((memberId) =>
      hasTurnRoute ? channelService.getMemberTurn(channelId, memberId) : null,
    ),
  );
  if (isCancelled()) return;
  memberIds.forEach((memberId, index) =>
    useChannelTurnStore.getState().seed(channelId, generation, memberId, messages[index]),
  );
  useChannelTurnStore.getState().settleRecovery(channelId, generation);
}

export function useChannelLive(channelId: string, members: readonly ChannelMember[]) {
  const streamEpoch = useChannelStore((state) => state.streamEpoch);
  const olderBeforeSeq = useChannelStore(
    (state) => state.channels[channelId]?.olderBeforeSeq ?? null,
  );
  const [isFetchingNextPage, setIsFetchingNextPage] = useState(false);

  useEffect(() => {
    useChannelStore.getState().holdChannel(channelId);
    const release = streamConnection.retain(resolveChannelClient(channelId));
    return () => {
      release();
      useChannelStore.getState().releaseChannel(channelId);
    };
  }, [channelId]);

  useEffect(() => () => useChannelTurnStore.getState().unregister(channelId), [channelId]);

  const memberChatIds = members
    .map((member) => member.chat_id)
    .sort()
    .join(',');
  const membersRef = useRef(members);
  membersRef.current = members;
  useEffect(() => {
    useChannelTurnStore.getState().register(channelId, membersRef.current);
  }, [channelId, memberChatIds]);

  useEffect(() => {
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const catchUp = (delayMs: number) => {
      const token = useChannelStore.getState().beginPermissionSync(channelId);
      const generation = useChannelTurnStore.getState().beginRecovery(channelId);
      void useChannelQueueStore.getState().fetchQueue(channelId);
      Promise.all([
        channelService.listMessages(channelId, catchUpPage(channelId)),
        channelService.listPermissions(channelId),
        channelService.getMemberActivity(channelId),
      ])
        .then(([messages, permissions, activity]) => {
          if (cancelled) return;
          useChannelStore.getState().syncMessages(channelId, messages);
          useChannelStore.getState().syncPermissions(channelId, token, permissions);
          useChannelStore.getState().syncActivity(channelId, activity);
          void markChannelViewed(queryClient, channelId);
          return recoverTurns(channelId, generation, () => cancelled);
        })
        .catch((error) => {
          if (cancelled) return;
          logger.error('Channel catch-up failed', 'useChannelLive', error);
          retryTimer = setTimeout(
            () => catchUp(Math.min(delayMs * 2, RETRY_MAX_DELAY_MS)),
            delayMs,
          );
        });
    };
    catchUp(RETRY_BASE_DELAY_MS);

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [channelId, streamEpoch]);

  const fetchNextPage = useCallback(() => {
    if (olderBeforeSeq === null) return;
    setIsFetchingNextPage(true);
    channelService
      .listMessages(channelId, { before_seq: olderBeforeSeq, limit: MESSAGE_PAGE_SIZE })
      .then((messages) =>
        useChannelStore.getState().syncOlderMessages(channelId, olderBeforeSeq, messages),
      )
      .catch((error) =>
        logger.error('Loading older channel messages failed', 'useChannelLive', error),
      )
      .finally(() => setIsFetchingNextPage(false));
  }, [channelId, olderBeforeSeq]);

  return { hasNextPage: olderBeforeSeq !== null, isFetchingNextPage, fetchNextPage };
}
