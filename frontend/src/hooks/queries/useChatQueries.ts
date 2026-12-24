import {
  infiniteQueryOptions,
  keepPreviousData,
  replaceEqualDeep,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { InfiniteData, UseQueryOptions, QueryClient } from '@tanstack/react-query';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { retryTransientOnce } from '@/hooks/queries/listLoad';
import { channelQuery, evictChannel } from '@/hooks/queries/useChannelQueries';
import { useChannelStore } from '@/store/channelStore';
import { useMachineStore } from '@/store/machineStore';
import { channelMachineId, chatMachineId, useChatMachineId } from '@/store/machineOrigin';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { forgetChat, forgetChatsForMachine } from '@/store/forgetChat';
import type { ComposerSelection } from '@/store/uiStore';
import type { PaginatedMessages } from '@/types/api.types';
import type { Channel } from '@/types/channel.types';
import type { Chat, ChatSearchResponse, ContextUsage, CreateChatRequest } from '@/types/chat.types';
import { isChatRefused } from '@/types/errors.types';
import { logger } from '@/utils/logger';
import { isMobileApp } from '@/utils/platform';
import { dropSavedChats, readSavedChat, saveChatPage } from '@/utils/savedChats';
import { savedChatsStorage } from '@/utils/storage';
import { createMutation } from './createMutation';
import { queryKeys } from './queryKeys';
import {
  GLOBAL_WORKSPACE_SENTINEL,
  applyCreatedChat,
  evictThread,
  invalidateMachineChatLists,
  patchChatInCache,
} from './chatListCache';

const CHATS_PER_PAGE = 25;
const RECENT_CHATS_PER_PAGE = 100;

export const MESSAGE_PAGE_SIZE = 20;

export const infiniteChatsQueryKey = (options?: {
  perPage?: number;
  workspaceId?: string;
  pinned?: boolean;
  archived?: boolean;
}) =>
  queryKeys.machine.chatsInfinite(
    LOCAL_MACHINE_ID,
    options?.perPage ?? CHATS_PER_PAGE,
    options?.workspaceId ?? GLOBAL_WORKSPACE_SENTINEL,
    options?.pinned ?? null,
    options?.archived ?? false,
  );

export const useInfiniteChatsQuery = (options?: {
  perPage?: number;
  workspaceId?: string;
  pinned?: boolean;
  archived?: boolean;
  enabled?: boolean;
}) => {
  const perPage = options?.perPage ?? CHATS_PER_PAGE;
  const workspaceId = options?.workspaceId;
  const pinned = options?.pinned;
  const archived = options?.archived;

  return useInfiniteQuery({
    queryKey: infiniteChatsQueryKey({ perPage, workspaceId, pinned, archived }),
    queryFn: async ({ pageParam }) => {
      const page = pageParam as number;
      return chatService.listChats(LOCAL_MACHINE_ID, {
        page,
        per_page: perPage,
        workspace_id: workspaceId,
        pinned,
        archived,
      });
    },
    getNextPageParam: (lastPage) => {
      const nextPage = lastPage.page + 1;
      return nextPage <= lastPage.pages ? nextPage : undefined;
    },
    initialPageParam: 1,
    enabled: options?.enabled ?? true,
    gcTime: 1000 * 60 * 1,
    retry: retryTransientOnce,
    // Snapshot hydrates first paint; always refetch so out-of-band creates surface.
    refetchOnMount: 'always',
  });
};

// Backs the composer's `@` chat mentions: one fetch per staleTime window, filtered
// client-side like files. Includes sub-threads (the top-level-only sidebar doesn't).
export const useRecentChatsQuery = (enabled: boolean) => {
  return useQuery({
    queryKey: queryKeys.machine.chatsRecent(LOCAL_MACHINE_ID),
    queryFn: () =>
      chatService.listChats(LOCAL_MACHINE_ID, {
        page: 1,
        per_page: RECENT_CHATS_PER_PAGE,
        include_sub_threads: true,
      }),
    enabled,
    staleTime: 1000 * 60 * 5,
  });
};

export const useSearchChatsQuery = (
  query: string,
  options?: Partial<UseQueryOptions<ChatSearchResponse>>,
) => {
  const trimmed = query.trim();
  return useQuery({
    queryKey: queryKeys.machine.chatsSearch(LOCAL_MACHINE_ID, trimmed),
    queryFn: () => chatService.searchChats(LOCAL_MACHINE_ID, trimmed),
    enabled: trimmed.length >= 2,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
    ...options,
  });
};

// The server checkpoints a running reply behind its stream, so a read can answer with less
// than the cache holds; everything the stream doesn't write comes from the answer.
// An ended row is final even below the seq of its terminal event.
function keepLiveReplies(cached: unknown, answer: unknown): unknown {
  const live = new Map(
    (cached as InfiniteData<PaginatedMessages> | undefined)?.pages
      .flatMap((page) => page.items)
      .filter((message) => message.stream_status === 'in_progress')
      .map((message) => [message.id, message]),
  );
  const data = answer as InfiniteData<PaginatedMessages>;
  const merged = {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      items: page.items.map((message) => {
        const reply = live.get(message.id);
        if (
          !reply ||
          message.stream_status !== 'in_progress' ||
          reply.last_seq <= message.last_seq
        ) {
          return message;
        }
        const answeredIds = new Set(message.attachments.map(({ id }) => id));
        return {
          ...message,
          content_text: reply.content_text,
          content_render: reply.content_render,
          last_seq: reply.last_seq,
          active_stream_id: reply.active_stream_id,
          tool_results_omitted: reply.tool_results_omitted,
          attachments: [
            ...message.attachments,
            ...reply.attachments.filter(({ id }) => !answeredIds.has(id)),
          ],
        };
      }),
    })),
  };
  return replaceEqualDeep(cached, merged);
}

// A mounted chat keeps its messages until ChatPage has seen the refusal and left
function dropRefusedCopy(queryClient: QueryClient, chatId: string, error: unknown): void {
  if (!isChatRefused(error)) return;
  dropSavedChats((id) => id === chatId);
  queryClient.removeQueries({
    queryKey: queryKeys.messages(chatId),
    type: 'inactive',
    predicate: (query) => query.state.dataUpdatedAt === 0,
  });
}

const messagesQuery = (chatId: string | undefined, limit: number = MESSAGE_PAGE_SIZE) =>
  infiniteQueryOptions({
    queryKey: queryKeys.messages(chatId),
    queryFn: async ({ pageParam, client }) => {
      const revision = savedChatsStorage.getRevision();
      const page = await chatService
        .getMessages(chatId!, { cursor: pageParam, limit })
        .catch((error: unknown) => {
          dropRefusedCopy(client, chatId!, error);
          throw error;
        });
      if (!pageParam) saveChatPage(client, chatId!, page.items, revision);
      return page;
    },
    // Time 0 marks the copy as unconfirmed: it is stale, so the server is still asked
    initialData: () => readSavedChat(chatId),
    initialDataUpdatedAt: 0,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    initialPageParam: undefined as string | undefined,
    structuralSharing: keepLiveReplies,
    // Pages are small once tool results are omitted, so switching back to a
    // recent chat can skip the download.
    gcTime: 1000 * 60 * 10,
  });

export const useInfiniteMessagesQuery = (
  chatId: string | undefined,
  limit: number = MESSAGE_PAGE_SIZE,
) => {
  return useInfiniteQuery({
    ...messagesQuery(chatId, limit),
    enabled: !!chatId,
  });
};

// Completed messages are immutable, so the full render never goes stale.
export const useMessageRenderQuery = (chatId: string, messageId: string, enabled: boolean) => {
  return useQuery({
    queryKey: queryKeys.messageRender(messageId),
    queryFn: () => chatService.getMessageRender(chatId, messageId),
    enabled,
    staleTime: Infinity,
  });
};

export const chatQuery = (chatId: string | undefined) => ({
  queryKey: queryKeys.chat(chatId),
  queryFn: async ({ client }: { client: QueryClient }) => {
    const chat = await chatService.getChat(chatId!).catch((error: unknown) => {
      dropRefusedCopy(client, chatId!, error);
      throw error;
    });
    if (chat.archived_at) dropSavedChats((id) => id === chat.id);
    return chat;
  },
  gcTime: 1000 * 60 * 30,
});

export const useChatQuery = (
  chatId: string | undefined,
  options?: Partial<UseQueryOptions<Chat>>,
) => {
  return useQuery({
    ...chatQuery(chatId),
    enabled: !!chatId,
    ...options,
  });
};

// Remote chats throw until their machine is online, which it never is at launch.
export async function prefetchChatOpen(queryClient: QueryClient, chatId: string): Promise<void> {
  if (chatMachineId(chatId) !== LOCAL_MACHINE_ID) return;
  await Promise.allSettled([
    queryClient.prefetchQuery(chatQuery(chatId)),
    queryClient.prefetchInfiniteQuery(messagesQuery(chatId)),
  ]);
}

// The page goes straight to the store: ChannelView mounts only once the detail has answered,
// and drops the page it reads itself when the stream opens meanwhile.
export async function prefetchChannelOpen(
  queryClient: QueryClient,
  channelId: string,
): Promise<void> {
  if (channelMachineId(channelId) !== LOCAL_MACHINE_ID) return;
  useChannelStore.getState().holdChannel(channelId);
  await Promise.allSettled([
    queryClient.prefetchQuery(channelQuery(channelId)),
    channelService
      .listMessages(channelId, { limit: MESSAGE_PAGE_SIZE })
      .then((messages) => useChannelStore.getState().syncMessages(channelId, messages)),
  ]);
}

// A failed lookup counts as top-level, so it notifies rather than drops.
export async function fetchIsSubThread(queryClient: QueryClient, chatId: string): Promise<boolean> {
  try {
    return Boolean((await queryClient.ensureQueryData(chatQuery(chatId))).parent_chat_id);
  } catch {
    return false;
  }
}

export const useContextUsageQuery = (
  chatId: string | undefined,
  options?: Partial<UseQueryOptions<ContextUsage>>,
) => {
  return useQuery({
    queryKey: queryKeys.contextUsage(chatId),
    queryFn: () => chatService.getContextUsage(chatId!),
    enabled: !!chatId,
    staleTime: 0,
    ...options,
  });
};

export const useOutsideFileQuery = (chatId: string | undefined, path: string, enabled: boolean) =>
  useQuery({
    queryKey: queryKeys.chatOutsideFile(chatId, path),
    queryFn: () => chatService.getOutsideFile(chatId!, path),
    enabled: enabled && !!chatId,
    staleTime: 0,
    retry: false,
  });

// The limits belong to the machine's Claude login, so every chat on a machine shares one entry.
export const useRateLimitsQuery = (chatId: string) => {
  return useQuery({
    queryKey: queryKeys.machine.rateLimits(useChatMachineId(chatId)),
    queryFn: () => chatService.getRateLimits(chatId),
    staleTime: 0,
  });
};

// Optimistic unread clear + server stamp; fire-and-forget (failed stamp resurfaces on refetch).
export async function markChatViewed(queryClient: QueryClient, chatId: string): Promise<void> {
  patchChatInCache(queryClient, chatId, (chat) =>
    chat.unread ? { ...chat, unread: false } : chat,
  );

  try {
    await chatService.markChatViewed(chatId);
  } catch (error) {
    logger.error('Failed to mark chat viewed', 'markChatViewed', error);
    return;
  }
  // Remote pages poll: one fetched before the stamp landed restores the dot over the
  // patch, so refetch them only after it landed.
  const machineId = chatMachineId(chatId);
  if (machineId !== LOCAL_MACHINE_ID) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.machine.chats(machineId) });
  }
}

export const useCreateChatMutation = createMutation<
  Chat,
  Error,
  { machineId: string; data: CreateChatRequest }
>(
  ({ machineId, data }) => chatService.createChat(machineId, data),
  (queryClient, newChat) => applyCreatedChat(queryClient, newChat),
);

export const useForkChatMutation = createMutation<Chat, Error, string>(
  (chatId) => chatService.forkChat(chatId, { asSubThread: false }),
  (queryClient, newChat) => applyCreatedChat(queryClient, newChat),
);

export const usePromoteChatMutation = createMutation<Chat, Error, Chat>(
  (subThread) => chatService.promoteChat(subThread.id),
  async (queryClient, promotedChat, subThread) => {
    await applyCreatedChat(queryClient, promotedChat);
    if (subThread.parent_chat_id) {
      await queryClient.invalidateQueries({
        queryKey: queryKeys.subThreads(subThread.parent_chat_id),
      });
    }
  },
);

export const useUpdateChatMutation = createMutation<
  Chat,
  Error,
  { chatId: string; updateData: { title?: string } }
>(
  ({ chatId, updateData }) => chatService.updateChat(chatId, updateData),
  (queryClient, updatedChat) => {
    queryClient.setQueryData(queryKeys.chat(updatedChat.id), updatedChat);

    // Patch + invalidate, not either alone: the patch renames cached entries instantly,
    // the refetch fixes membership — updated_at bumps can pull in an uncached chat.
    patchChatInCache(queryClient, updatedChat.id, (chat) => ({
      ...updatedChat,
      sub_thread_count: chat.sub_thread_count,
    }));
    void invalidateMachineChatLists(queryClient, chatMachineId(updatedChat.id));

    if (updatedChat.parent_chat_id) {
      queryClient.invalidateQueries({
        queryKey: queryKeys.subThreads(updatedChat.parent_chat_id),
      });
    }
  },
);

export const usePinChatMutation = createMutation<Chat, Error, { chatId: string; pinned: boolean }>(
  ({ chatId, pinned }) => (pinned ? chatService.pinChat(chatId) : chatService.unpinChat(chatId)),
  (queryClient, updatedChat) => {
    queryClient.setQueryData(queryKeys.chat(updatedChat.id), updatedChat);

    // Pin changes sort (pinned_at/updated_at) and may move chats into/out of cached pages.
    void invalidateMachineChatLists(queryClient, chatMachineId(updatedChat.id));
  },
);

export const useArchiveChatMutation = createMutation<
  Chat,
  Error,
  { chatId: string; archived: boolean }
>(
  ({ chatId, archived }) =>
    archived ? chatService.archiveChat(chatId) : chatService.unarchiveChat(chatId),
  (queryClient, updatedChat) => {
    queryClient.setQueryData(queryKeys.chat(updatedChat.id), updatedChat);
    // The server archived or unarchived the sub-threads with their parent
    for (const [queryKey, data] of queryClient.getQueriesData<Chat | Chat[]>({
      queryKey: queryKeys.chatAll,
    })) {
      if (!Array.isArray(data) && data?.parent_chat_id === updatedChat.id) {
        queryClient.setQueryData(queryKey, { ...data, archived_at: updatedChat.archived_at });
      }
    }
    if (updatedChat.archived_at) dropArchivedCopies(queryClient, updatedChat.id);
    void invalidateMachineChatLists(queryClient, chatMachineId(updatedChat.id));
  },
);

async function fetchSubThreadIds(
  queryClient: QueryClient,
  chatId: string,
  options: { staleTime?: number } = {},
): Promise<string[]> {
  if (queryClient.getQueryData<Chat>(queryKeys.chat(chatId))?.parent_chat_id) return [];
  try {
    const subThreads = await queryClient.fetchQuery({
      queryKey: queryKeys.subThreads(chatId),
      queryFn: () => chatService.getSubThreads(chatId),
      ...options,
    });
    return subThreads.map((sub) => sub.id);
  } catch {
    if (chatMachineId(chatId) === LOCAL_MACHINE_ID) savedChatsStorage.clear();
    return (queryClient.getQueryData<Chat[]>(queryKeys.subThreads(chatId)) ?? []).map(
      (sub) => sub.id,
    );
  }
}

// The server archives the sub-threads with their parent, and not every one is known here
export function dropArchivedCopies(queryClient: QueryClient, chatId: string): void {
  if (!isMobileApp() || chatMachineId(chatId) !== LOCAL_MACHINE_ID) return;
  dropSavedChats((id) => id === chatId);
  if (savedChatsStorage.read().length === 0) return;
  void fetchSubThreadIds(queryClient, chatId, { staleTime: 0 }).then((subThreadIds) =>
    dropSavedChats((id) => subThreadIds.includes(id)),
  );
}

function evictDeletedChat(queryClient: QueryClient, subThreadIds: string[], chatId: string) {
  evictThread(queryClient, { kind: 'chat', id: chatId });

  // One pass: find parent if sub-thread, collect cached children if deleting a parent.
  let parentId = queryClient.getQueryData<Chat>(queryKeys.chat(chatId))?.parent_chat_id;
  const childIds = new Set(subThreadIds);
  const allCachedEntries = queryClient.getQueriesData<Chat | Chat[]>({
    queryKey: queryKeys.chatAll,
  });
  for (const [key, data] of allCachedEntries) {
    if (!parentId && Array.isArray(data) && data.some((sub) => sub.id === chatId)) {
      parentId = key[1] as string;
    }
    if (!Array.isArray(data) && data?.parent_chat_id === chatId) childIds.add(data.id);
  }
  for (const childId of childIds) {
    queryClient.removeQueries({ queryKey: queryKeys.chat(childId) });
    queryClient.removeQueries({ queryKey: queryKeys.messages(childId) });
    queryClient.removeQueries({ queryKey: queryKeys.contextUsage(childId) });
    forgetChat(childId);
  }

  if (parentId) {
    queryClient.invalidateQueries({ queryKey: queryKeys.subThreads(parentId) });
  }

  queryClient.removeQueries({ queryKey: queryKeys.chat(chatId) });
  queryClient.removeQueries({ queryKey: queryKeys.contextUsage(chatId) });
  queryClient.removeQueries({ queryKey: queryKeys.subThreads(chatId) });
  // After the last chatMachineId reader: forgetting drops the chat's origin.
  void invalidateMachineChatLists(queryClient, chatMachineId(chatId));
  forgetChat(chatId);

  // The server deletes channels linked to the chat with it.
  const linkedChannels = new Map<string, Channel>();
  const cachedChannels = [
    ...queryClient
      .getQueriesData<Channel[]>({ queryKey: queryKeys.channelsAll })
      .flatMap(([, channels]) => channels ?? []),
    ...queryClient
      .getQueriesData<Channel>({
        queryKey: queryKeys.channelAll,
        predicate: (query) => query.queryKey.length === queryKeys.channel().length,
      })
      .flatMap(([, channel]) => (channel ? [channel] : [])),
  ];
  for (const channel of cachedChannels) {
    if (channel.parent_chat_id === chatId) linkedChannels.set(channel.id, channel);
  }
  for (const channel of linkedChannels.values()) void evictChannel(queryClient, channel);
}

export const useDeleteChatMutation = createMutation<string[], Error, string>(
  async (chatId, { client }) => {
    const subThreadIds = await fetchSubThreadIds(client, chatId);
    await chatService.deleteChat(chatId);
    return subThreadIds;
  },
  evictDeletedChat,
);

export async function discardUnusedChat(queryClient: QueryClient, chatId: string): Promise<void> {
  await chatService.discardUnusedChat(chatId);
  evictDeletedChat(queryClient, [], chatId);
}

// Wipe every online machine; drop successful machines' caches and state even if another fails.
export const useDeleteAllChatsMutation = () => {
  const queryClient = useQueryClient();
  return useMutation<void, Error, void>({
    mutationFn: async () => {
      const { machines, connections } = useMachineStore.getState();
      const machineIds = [
        LOCAL_MACHINE_ID,
        ...machines.filter(({ id }) => connections[id]?.status === 'online').map(({ id }) => id),
      ];
      const results = await Promise.allSettled(
        machineIds.map(async (id) => {
          await chatService.deleteAllChats(id);
          if (id === LOCAL_MACHINE_ID) savedChatsStorage.clear();
          queryClient.removeQueries({ queryKey: queryKeys.machine.chats(id) });
          queryClient.invalidateQueries({ queryKey: queryKeys.machine.workspaces(id) });
          // Only the server knows which chats the wipe kept as channel members, so a
          // machine whose channel list fails to load keeps its state.
          let survivingChannels: Channel[];
          try {
            survivingChannels = await queryClient.fetchQuery({
              queryKey: queryKeys.channels(id),
              queryFn: () => channelService.listChannels(id),
              staleTime: 0,
            });
          } catch {
            return;
          }
          forgetChatsForMachine(id, survivingChannels);
        }),
      );
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failed) {
        throw failed.reason instanceof Error
          ? failed.reason
          : new Error('Failed to delete all chats');
      }
    },
  });
};

interface EnhancePromptParams {
  prompt: string;
  modelId: string;
}

export const useSubThreadsQuery = (chatId: string | undefined) => {
  return useQuery({
    queryKey: queryKeys.subThreads(chatId),
    queryFn: () => chatService.getSubThreads(chatId!),
    enabled: !!chatId,
  });
};

// parentChatId is captured in the closure — safe because the dialog closes
// on create (onClose + navigate), so the parentChatId can't go stale.
export const useCreateSubThreadMutation = (parentChatId: string) => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (data: CreateChatRequest) =>
      chatService.createChat(chatMachineId(parentChatId), data),
    onSuccess: (newChat) => applyCreatedChat(queryClient, newChat),
  });
};

export const useGenerateChatTitleMutation = () => {
  return useMutation({
    mutationFn: (chatId: string) => chatService.generateChatTitle(chatId),
  });
};

export const useEnhancePromptMutation = () => {
  return useMutation({
    mutationFn: ({ prompt, modelId }: EnhancePromptParams) =>
      chatService.enhancePrompt(prompt, modelId),
  });
};

interface AskAboutCodeParams {
  chatId: string;
  selection: ComposerSelection;
  question: string;
  modelId: string;
}

export const useAskAboutCodeMutation = () => {
  return useMutation({
    mutationFn: ({ chatId, selection, question, modelId }: AskAboutCodeParams) =>
      chatService.askAboutCode(chatId, selection, question, modelId),
  });
};
