import { useStreamStore } from '@/store/streamStore';
import { useElicitationStore } from '@/store/elicitationStore';
import { usePermissionStore } from '@/store/permissionStore';
import { chatMachineId } from '@/store/machineOrigin';
import { syncChatStatus } from '@/services/chatStatusSync';
import { queryClient } from '@/lib/queryClient';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { logger } from '@/utils/logger';
import { ServiceError } from '@/types/errors.types';
import type { ActiveStreamSnapshot, StreamMetadata } from '@/types/stream.types';

// Re-check before remove — an EventSource may attach while the status request is in flight.
// Returns whether it pruned, and so already refetches the chat.
export function pruneIfStillOrphan(chatId: string, markDone: boolean): boolean {
  const store = useStreamStore.getState();
  if (store.getStreamByChat(chatId)) return false;
  if (!store.activeStreamMetadata.some((meta) => meta.chatId === chatId)) return false;
  store.removeStreamMetadata(chatId);
  // Orphans have no complete envelope; only confirmed-settled prune earns the Done badge
  // (a failed status probe is a guess, not evidence of completion).
  if (markDone) store.markCompleted(chatId);
  void queryClient.invalidateQueries({ queryKey: queryKeys.messages(chatId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.chat(chatId), exact: true });
  return true;
}

function isChatBlocked(chatId: string): boolean {
  return (
    usePermissionStore.getState().pendingRequests.has(chatId) ||
    useElicitationStore.getState().pendingRequests.has(chatId)
  );
}

export async function reconcileOrphan(
  orphan: StreamMetadata,
  isCancelled: () => boolean,
  logContext: string,
): Promise<void> {
  const { chatId } = orphan;
  // A foreground stream or a newer turn owns the chat from then on.
  const isCurrent = () => {
    const store = useStreamStore.getState();
    return (
      !isCancelled() &&
      !store.getStreamByChat(chatId) &&
      store.activeStreamMetadata.includes(orphan)
    );
  };
  try {
    // Also records pending approvals/questions: an unopened chat has no other feed for them.
    const status = await syncChatStatus(chatId, isCurrent);
    if (isCurrent() && !status?.has_active_task) pruneIfStillOrphan(chatId, true);
  } catch (error) {
    // Pruning a chat the server never answered for would lose its Done badge.
    if (!(error instanceof ServiceError && error.status)) return;
    logger.error('Stream prune check failed', logContext, error);
    // A blocked chat stays tracked: only a later successful probe can clear
    // approvals answered elsewhere.
    if (isCurrent() && !isChatBlocked(chatId)) pruneIfStillOrphan(chatId, false);
  }
}

// Register backend snapshot for turns started before launch.
// Already-tracked streams are left alone.
export function registerActiveStreams(streams: ActiveStreamSnapshot[]): void {
  for (const stream of streams) {
    useStreamStore.getState().addStreamMetadataIfAbsent({
      chatId: stream.chat_id,
      messageId: stream.message_id,
      startTime: Date.now(),
    });
  }
}

// Reconcile one machine's tracked streams after an SSE gap. Entries that changed while the
// request was in flight are newer than its answer.
export async function resyncActiveStreams(
  machineId: string,
  getStreams: () => Promise<ActiveStreamSnapshot[]>,
  isCancelled: () => boolean,
  logContext: string,
): Promise<void> {
  const trackedBefore = useStreamStore.getState().activeStreamMetadata;
  let streams: ActiveStreamSnapshot[];
  try {
    streams = await getStreams();
  } catch (error) {
    logger.error('Active stream resync failed', logContext, error);
    return;
  }
  if (isCancelled()) return;

  for (const { chat_id: chatId, message_id: messageId } of streams) {
    const { activeStreamMetadata, addStreamMetadata } = useStreamStore.getState();
    const tracked = activeStreamMetadata.find((meta) => meta.chatId === chatId);
    if (tracked && (tracked.messageId === messageId || !trackedBefore.includes(tracked))) continue;
    // The turn ended after the server answered.
    const endedSince =
      !tracked &&
      trackedBefore.some((meta) => meta.chatId === chatId && meta.messageId === messageId);
    if (endedSince) continue;
    addStreamMetadata({ chatId, messageId, startTime: Date.now() });
  }

  const runningChatIds = new Set(streams.map((stream) => stream.chat_id));
  const store = useStreamStore.getState();
  const orphans = store.activeStreamMetadata.filter(
    (meta) =>
      !store.getStreamByChat(meta.chatId) &&
      (runningChatIds.has(meta.chatId) ||
        (trackedBefore.includes(meta) && chatMachineId(meta.chatId) === machineId)),
  );
  await Promise.all(orphans.map((orphan) => reconcileOrphan(orphan, isCancelled, logContext)));
}
