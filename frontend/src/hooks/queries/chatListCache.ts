import { replaceEqualDeep } from '@tanstack/react-query';
import type { InfiniteData, Query, QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { chatMachineId } from '@/store/machineOrigin';
import { useUIStore } from '@/store/uiStore';
import type { PaginatedChats } from '@/types/api.types';
import type { Channel } from '@/types/channel.types';
import type { Chat } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { LastThread } from '@/types/ui.types';
import { dropSavedChats } from '@/utils/savedChats';

export const GLOBAL_WORKSPACE_SENTINEL = 'all';

// Global infinite chats: key[5]=GLOBAL_WORKSPACE_SENTINEL, key[6]=null (unpinned),
// key[7]=false (not archived).
function isGlobalChatsQuery(query: Query): boolean {
  const key = query.queryKey;
  return (
    key.length >= 8 && key[5] === GLOBAL_WORKSPACE_SENTINEL && key[6] === null && key[7] === false
  );
}

// queryKeys.machine.chatsPage(<any machine>, <any page>, <either list>)
const isMachineChatsPage = ({ queryKey }: Query) =>
  queryKey[0] === 'machine' && queryKey[2] === 'chats' && queryKey[3] === 'page';

const hasChat = (page: PaginatedChats, chatId: string) =>
  page.items.some((chat) => chat.id === chatId);

const withoutChat = (page: PaginatedChats, chatId: string): PaginatedChats => ({
  ...page,
  items: page.items.filter((chat) => chat.id !== chatId),
  total: Math.max(0, page.total - 1),
});

const patchPageChat = (
  page: PaginatedChats,
  chatId: string,
  patch: (chat: Chat) => Chat,
): PaginatedChats => ({
  ...page,
  items: page.items.map((chat) => (chat.id === chatId ? patch(chat) : chat)),
});

export async function invalidateMachineChatLists(
  queryClient: QueryClient,
  machineId: string,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.machine.chats(machineId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.machine.workspaces(machineId) }),
  ]);
}

// Shared by create-chat mutation + chat_created SSE. Dedup by id — both paths fire
// for local creates; second-pass invalidations are intentional (don't suppress).
export function invalidateSubThreadListsContaining(queryClient: QueryClient, chatId: string): void {
  const lists = queryClient.getQueriesData<Chat[]>({
    queryKey: queryKeys.chatAll,
    predicate: (query) => query.queryKey[2] === 'sub-threads',
  });
  for (const [queryKey, subThreads] of lists) {
    if (subThreads?.some((chat) => chat.id === chatId)) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }
}

export async function applyCreatedChat(queryClient: QueryClient, newChat: Chat): Promise<void> {
  queryClient.setQueryData(queryKeys.chat(newChat.id), newChat);
  const machineId = chatMachineId(newChat.id);

  if (newChat.parent_chat_id) {
    // Sub-thread create bumps parent updated_at (workspace ordering).
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.subThreads(newChat.parent_chat_id) }),
      invalidateMachineChatLists(queryClient, machineId),
    ]);
    return;
  }

  invalidateSubThreadListsContaining(queryClient, newChat.id);

  if (machineId !== LOCAL_MACHINE_ID) {
    void invalidateMachineChatLists(queryClient, machineId);
    return;
  }

  queryClient.invalidateQueries({ queryKey: queryKeys.machine.chatsRecent(LOCAL_MACHINE_ID) });

  queryClient.setQueriesData<InfiniteData<PaginatedChats>>(
    {
      queryKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID),
      predicate: isGlobalChatsQuery,
    },
    (oldData) => {
      if (!oldData) return oldData;
      if (oldData.pages.some((page) => hasChat(page, newChat.id))) {
        return oldData;
      }
      return {
        ...oldData,
        pages: oldData.pages.map((page, index) =>
          index === 0 ? { ...page, items: [newChat, ...page.items], total: page.total + 1 } : page,
        ),
      };
    },
  );

  queryClient.invalidateQueries({
    queryKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID),
    predicate: (query) => !isGlobalChatsQuery(query),
  });

  queryClient.invalidateQueries({ queryKey: queryKeys.machine.workspaces(LOCAL_MACHINE_ID) });
}

export function patchQueryData<T>(query: Query<T> | undefined, update: (data: T) => T): void {
  if (!query?.state.data) return;
  const prev = query.state.data;
  const next = replaceEqualDeep(prev, update(prev));
  if (next !== prev) query.setState({ data: next });
}

// Patch the single-chat query and every cached list row of the chat, local and remote.
export function patchChatInCache(
  queryClient: QueryClient,
  chatId: string,
  patch: (chat: Chat) => Chat,
) {
  const cache = queryClient.getQueryCache();
  patchQueryData(cache.find<Chat>({ queryKey: queryKeys.chat(chatId), exact: true }), patch);
  for (const [queryKey] of queryClient.getQueriesData<InfiniteData<PaginatedChats>>({
    queryKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID),
  })) {
    patchQueryData(cache.find<InfiniteData<PaginatedChats>>({ queryKey, exact: true }), (data) => ({
      ...data,
      pages: data.pages.map((page) => patchPageChat(page, chatId, patch)),
    }));
  }
  patchQueryData(
    cache.find<PaginatedChats>({
      queryKey: queryKeys.machine.chatsRecent(LOCAL_MACHINE_ID),
      exact: true,
    }),
    (data) => patchPageChat(data, chatId, patch),
  );
  for (const [queryKey] of queryClient.getQueriesData<PaginatedChats>({
    queryKey: ['machine'],
    predicate: isMachineChatsPage,
  })) {
    patchQueryData(cache.find<PaginatedChats>({ queryKey, exact: true }), (data) =>
      patchPageChat(data, chatId, patch),
    );
  }
}

// Drops a thread that is gone (deleted here, or answering 404) from the record `/` reopens and
// from every cached list that could offer it, so nothing picks it before those lists refetch.
// A channel's nested position under its parent chat comes from the same channel lists.
export function evictThread(queryClient: QueryClient, { kind, id }: LastThread): void {
  const { lastThread } = useUIStore.getState();
  if (lastThread?.kind === kind && lastThread.id === id) useUIStore.setState({ lastThread: null });
  if (kind === 'channel') {
    queryClient.setQueriesData<Channel[]>({ queryKey: queryKeys.channelsAll }, (channels) =>
      channels?.filter((channel) => channel.id !== id),
    );
    return;
  }
  dropSavedChats((chatId) => chatId === id);
  queryClient.removeQueries({ queryKey: queryKeys.messages(id) });
  queryClient.setQueriesData<InfiniteData<PaginatedChats>>(
    { queryKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID) },
    (data) =>
      data?.pages.some((page) => hasChat(page, id))
        ? { ...data, pages: data.pages.map((page) => withoutChat(page, id)) }
        : data,
  );
  // Every machine's pages, not the chat's origin: a reload can restore persisted pages for
  // a chat whose origin was already forgotten
  queryClient.setQueriesData<PaginatedChats>(
    { queryKey: ['machine'], predicate: isMachineChatsPage },
    (page) => (page && hasChat(page, id) ? withoutChat(page, id) : page),
  );
}
