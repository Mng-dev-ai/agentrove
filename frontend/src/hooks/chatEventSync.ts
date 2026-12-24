import type { InfiniteData, Query, QueryClient } from '@tanstack/react-query';
import {
  applyCreatedChat,
  invalidateMachineChatLists,
  invalidateSubThreadListsContaining,
  patchChatInCache,
  patchQueryData,
} from '@/hooks/queries/chatListCache';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { chatQuery, dropArchivedCopies } from '@/hooks/queries/useChatQueries';
import { addAttachmentInCache, insertStartedTurnInCache } from '@/hooks/stream/cachePatch';
import { getMachineClient } from '@/lib/api';
import type { AuthEventSource } from '@/services/authEventSource';
import { chatMachineId } from '@/store/machineOrigin';
import { useStreamStore } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import { resyncActiveStreams } from '@/utils/activeStreams';
import { subscribeChatEventsFeed } from '@/utils/chatEventsFeed';
import { logger } from '@/utils/logger';
import type { Chat, ChatEvent } from '@/types/chat.types';
import type { ActiveStreamSnapshot } from '@/types/stream.types';

// What a backend (local, or one paired machine) contributes to chat-event handling;
// everything else in this file is shared by every origin.
export interface ChatEventOrigin {
  machineId: string;
  logContext: string;
  createSource: () => Promise<AuthEventSource>;
  getActiveStreams: () => Promise<ActiveStreamSnapshot[]>;
  // False drops the event. May first record the event's chat as belonging to this origin.
  claim: (event: ChatEvent) => boolean;
  resyncOnOpen: boolean;
}

// A turn start unarchives the whole family on the server. Details only: list rows keep
// their state until the invalidated lists refetch, so the Archived view stays consistent.
function clearArchivedFamily(queryClient: QueryClient, rootId: string): void {
  for (const [queryKey, data] of queryClient.getQueriesData<Chat | Chat[]>({
    queryKey: queryKeys.chatAll,
  })) {
    if (Array.isArray(data) || !data?.archived_at) continue;
    if (data.id === rootId || data.parent_chat_id === rootId) {
      patchQueryData(queryClient.getQueryCache().find<Chat>({ queryKey, exact: true }), (chat) => ({
        ...chat,
        archived_at: null,
      }));
    }
  }
}

function applyChatEvent(
  queryClient: QueryClient,
  origin: ChatEventOrigin,
  event: MessageEvent,
): void {
  if (!event.data) return;
  let parsed: ChatEvent;
  try {
    parsed = JSON.parse(event.data) as ChatEvent;
  } catch (error) {
    logger.error('Malformed chat event', origin.logContext, error);
    return;
  }
  if (!origin.claim(parsed)) return;

  if (parsed.kind === 'pane_requested') {
    useUIStore.getState().revealBrowserForAgent(parsed.chat_id, parsed.channel_id);
    return;
  }

  if (parsed.kind === 'channel_created') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.channels(origin.machineId) });
    return;
  }

  if (parsed.kind === 'channel_renamed') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.channels(origin.machineId) });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.channel(parsed.channel_id),
      exact: true,
    });
    return;
  }

  if (parsed.kind === 'slash_commands_updated') {
    void queryClient.invalidateQueries({
      queryKey: queryKeys.machine.workspaceResources(origin.machineId, parsed.workspace_id),
    });
    return;
  }

  if (parsed.kind === 'chat_archived' || parsed.kind === 'chat_unarchived') {
    if (parsed.kind === 'chat_archived') dropArchivedCopies(queryClient, parsed.chat_id);
    void invalidateMachineChatLists(queryClient, origin.machineId);
    // Through chatQuery: mutation-seeded details have no queryFn, and the home redirect
    // reads unobserved ones
    for (const [, data] of queryClient.getQueriesData<Chat | Chat[]>({
      queryKey: queryKeys.chatAll,
    })) {
      if (Array.isArray(data) || !data) continue;
      if (data.id === parsed.chat_id || data.parent_chat_id === parsed.chat_id) {
        // A fetch still in flight from an earlier event would be joined, not replaced
        void queryClient
          .cancelQueries({ queryKey: queryKeys.chat(data.id), exact: true })
          .then(() => queryClient.prefetchQuery({ ...chatQuery(data.id), staleTime: 0 }));
      }
    }
    return;
  }

  if (parsed.kind === 'chat_created') {
    void applyCreatedChat(queryClient, parsed.chat).catch((error) =>
      logger.error('Chat cache update failed', origin.logContext, error),
    );
    useUIStore.getState().openChatTab(parsed.chat.id);
    return;
  }

  if (parsed.kind === 'title_updated') {
    // Mid-stream title backfill — patch caches so sidebar/tab rename without refetch.
    patchChatInCache(queryClient, parsed.chat_id, (chat) => ({
      ...chat,
      title: parsed.title,
    }));
    invalidateSubThreadListsContaining(queryClient, parsed.chat_id);
    return;
  }

  if (parsed.kind === 'message_attachment_added') {
    addAttachmentInCache(queryClient, parsed.chat_id, parsed.message_id, parsed.attachment);
    return;
  }

  if (parsed.kind === 'stream_started') {
    // Out-of-band turns on existing chats skip chat_created — open the tab here.
    useUIStore.getState().openChatTab(parsed.chat_id);
    // Server bumps updated_at — refetch so chats outside loaded pages surface.
    void invalidateMachineChatLists(queryClient, origin.machineId);
    void queryClient.invalidateQueries({ queryKey: queryKeys.chat(parsed.chat_id) });
    if (parsed.parent_chat_id) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.subThreads(parsed.parent_chat_id),
      });
    }
    insertStartedTurnInCache(queryClient, parsed);
    clearArchivedFamily(queryClient, parsed.parent_chat_id ?? parsed.chat_id);
    // Self-starts already have addStream; settled orphans pruned by useGlobalStream.
    useStreamStore.getState().addStreamMetadataIfAbsent({
      chatId: parsed.chat_id,
      messageId: parsed.message_id,
      startTime: Date.now(),
    });
  }
}

const hasOnePageAtMost = ({ state }: Query) =>
  ((state.data as InfiniteData<unknown> | undefined)?.pages.length ?? 0) <= 1;

// Per-user chat lifecycle SSE: out-of-band creates/turns (MCP, agents) surface live.
export function subscribeChatEvents(queryClient: QueryClient, origin: ChatEventOrigin): () => void {
  // Guards in-flight resync snapshots across teardown (logout flips enabled) —
  // a late response must not register ghost stream indicators.
  let cancelled = false;
  const ownsChatQuery = ({ queryKey }: Query) =>
    chatMachineId(queryKey[1] as string | undefined) === origin.machineId;

  const readMessages = (covers: (query: Query) => boolean) =>
    queryClient.invalidateQueries({
      queryKey: queryKeys.messagesAll,
      predicate: (query) => ownsChatQuery(query) && covers(query),
    });
  let wakeRead = Promise.resolve();

  const unsubscribe = subscribeChatEventsFeed({
    createSource: origin.createSource,
    onChatEvent: (event) => applyChatEvent(queryClient, origin, event),
    // Missed events while feed was down — refetch lists/caches and re-register streams.
    onResync: () => {
      void invalidateMachineChatLists(queryClient, origin.machineId);
      // Every machine's feed resyncs on a wake, so each refetches only its own chats.
      void queryClient.invalidateQueries({
        queryKey: queryKeys.chatAll,
        predicate: ownsChatQuery,
      });
      // Invalidating during the wake's read would discard its answer.
      const read = wakeRead;
      const deferred = new Set(
        queryClient
          .getQueryCache()
          .findAll({ queryKey: queryKeys.messagesAll, predicate: hasOnePageAtMost }),
      );
      void readMessages((query) => !deferred.has(query));
      void read.then(() => {
        if (cancelled || wakeRead !== read || !getMachineClient(origin.machineId).getToken())
          return;
        void readMessages((query) => deferred.has(query));
      });
      void resyncActiveStreams(
        origin.machineId,
        origin.getActiveStreams,
        () => cancelled,
        origin.logContext,
      );
    },
    // The feed takes two round trips to open; only chats with several pages to refetch wait for it.
    onWake: () => {
      wakeRead = getMachineClient(origin.machineId)
        .getValidToken()
        .then((token) => (token && !cancelled ? readMessages(hasOnePageAtMost) : undefined))
        .catch((error: unknown) =>
          logger.error('Message read on wake failed', origin.logContext, error),
        );
    },
    resyncOnOpen: origin.resyncOnOpen,
    logContext: origin.logContext,
  });

  return () => {
    cancelled = true;
    unsubscribe();
  };
}
