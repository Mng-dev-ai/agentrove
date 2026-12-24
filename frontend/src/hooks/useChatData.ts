import { useCallback, useEffect, useMemo, useRef } from 'react';
import { hashKey, useQueryClient, type Query } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { restartUnansweredQueries } from '@/hooks/queries/restartQueries';
import { useChatQuery, useInfiniteMessagesQuery } from '@/hooks/queries/useChatQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useChatMachineId } from '@/store/machineOrigin';
import { useOnlineRemoteMachineIds } from '@/store/machineStore';
import type { Message } from '@/types/chat.types';

type ThreadReadStatus =
  | 'answered'
  // The chat answered but its models failed, so nothing can be sent
  | 'modelless'
  | 'truncated'
  // The detail or the messages were never read and are being read
  | 'waiting'
  // The last read failed, and stays so until one succeeds
  | 'outdated'
  | 'unloaded';

export interface ThreadRead {
  status: ThreadReadStatus;
  // A failed read is being repeated
  isRetrying: boolean;
  // The messages are a saved copy the server hasn't answered yet
  messagesUnconfirmed: boolean;
  // A saved copy was shown, and the messages or the detail haven't answered yet
  sendHeld: boolean;
  retry: () => Promise<unknown>;
}

interface UseChatDataResult {
  currentChat: ReturnType<typeof useChatQuery>['data'];
  chatError: ReturnType<typeof useChatQuery>['error'];
  fetchedMessages: Message[];
  hasFetchedMessages: boolean;
  threadRead: ThreadRead;
  messagesQuery: ReturnType<typeof useInfiniteMessagesQuery>;
}

// Messages queries that showed a saved copy, until the chat's detail answers. Outside the hook:
// a pane can remount before then.
const copiedQueries = new WeakSet<Query>();

// Not the query's status: without data that goes back to pending as soon as a retry starts
const lastReadFailed = (query: { errorUpdatedAt: number; dataUpdatedAt: number }): boolean =>
  query.errorUpdatedAt > query.dataUpdatedAt;

export function useChatData(chatId: string | undefined): UseChatDataResult {
  const chatQuery = useChatQuery(chatId, { enabled: !!chatId });
  const messagesQuery = useInfiniteMessagesQuery(chatId);
  const queryClient = useQueryClient();
  const machineId = useChatMachineId(chatId);
  const onlineMachineIds = useOnlineRemoteMachineIds();

  useEffect(() => {
    if (!chatId) return;
    void queryClient.invalidateQueries(
      { predicate: (query) => query.queryKey[1] === chatId && query.state.status === 'error' },
      { cancelRefetch: false },
    );
  }, [chatId, machineId, onlineMachineIds, queryClient]);

  const fetchedMessages = useMemo(() => {
    if (!messagesQuery.data?.pages) return [];
    // Backend pages are DESC (newest first); reverse pages and items for chronological UI.
    const reversedPages = [...messagesQuery.data.pages].reverse();
    const allMessages = reversedPages.flatMap((page) => [...page.items].reverse());
    const seen = new Set<string>();
    return allMessages.filter((msg) => {
      if (seen.has(msg.id)) return false;
      seen.add(msg.id);
      return true;
    });
  }, [messagesQuery.data?.pages]);

  const retry = useCallback(() => {
    const hashes = [
      queryKeys.chat(chatId),
      queryKeys.messages(chatId),
      queryKeys.machine.models(machineId),
      [queryKeys.auth.user],
    ].map(hashKey);
    return restartUnansweredQueries(queryClient, ({ queryHash }) => hashes.includes(queryHash));
  }, [chatId, machineId, queryClient]);

  // The error of an older page stays on the query while a later refetch runs
  const olderPageFailureRef = useRef<{ chatId?: string; error: Error; loadedPages: number }>(
    undefined,
  );
  if (olderPageFailureRef.current?.chatId !== chatId) olderPageFailureRef.current = undefined;
  if (messagesQuery.isFetchNextPageError) {
    const { error, data } = messagesQuery;
    olderPageFailureRef.current = { chatId, error, loadedPages: data.pages.length };
  }
  const olderPageFailure = olderPageFailureRef.current;
  const olderPageFailed =
    !!olderPageFailure &&
    messagesQuery.hasNextPage &&
    messagesQuery.data?.pages.length === olderPageFailure.loadedPages;
  const outdatedReadAtRef = useRef<number>(undefined);
  if (lastReadFailed(messagesQuery) && messagesQuery.error !== olderPageFailure?.error) {
    outdatedReadAtRef.current = messagesQuery.dataUpdatedAt;
  }
  const modelsQuery = useModelsQuery({ machineId });
  const chatFailed = chatQuery.isPaused || lastReadFailed(chatQuery);
  const messagesFailed =
    messagesQuery.isPaused ||
    (lastReadFailed(messagesQuery) && messagesQuery.dataUpdatedAt === outdatedReadAtRef.current);
  const modelsFailed = !modelsQuery.data && lastReadFailed(modelsQuery);
  const isFirstRead =
    (chatQuery.isLoading && !chatFailed) || (messagesQuery.isLoading && !messagesFailed);

  let status: ThreadReadStatus = 'answered';
  if (isFirstRead) status = 'waiting';
  else if (!messagesQuery.data) status = 'unloaded';
  else if (chatFailed || messagesFailed) status = 'outdated';
  else if (modelsFailed) status = 'modelless';
  else if (olderPageFailed) status = 'truncated';
  const isRetrying =
    (chatFailed && chatQuery.isFetching) ||
    (messagesFailed && messagesQuery.isFetching) ||
    (modelsFailed && modelsQuery.isFetching) ||
    (olderPageFailed && messagesQuery.isFetching);
  const messagesUnconfirmed = !!messagesQuery.data && messagesQuery.dataUpdatedAt === 0;
  const cachedQuery = queryClient.getQueryCache().find({ queryKey: queryKeys.messages(chatId) });
  if (cachedQuery && messagesUnconfirmed) copiedQueries.add(cachedQuery);
  const copyShown = !!cachedQuery && copiedQueries.has(cachedQuery);
  const sendHeld = messagesUnconfirmed || (copyShown && !chatQuery.data);
  if (cachedQuery && !sendHeld) copiedQueries.delete(cachedQuery);
  const { fetchNextPage } = messagesQuery;
  const threadRead = useMemo(
    () => ({
      status,
      isRetrying,
      messagesUnconfirmed,
      sendHeld,
      retry: status === 'truncated' ? fetchNextPage : retry,
    }),
    [status, isRetrying, messagesUnconfirmed, sendHeld, fetchNextPage, retry],
  );

  return {
    currentChat: chatQuery.data,
    chatError: chatQuery.error,
    fetchedMessages,
    hasFetchedMessages: fetchedMessages.length > 0,
    threadRead,
    messagesQuery,
  };
}
