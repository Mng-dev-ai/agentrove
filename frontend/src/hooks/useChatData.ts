import { useCallback, useEffect, useMemo } from 'react';
import { hashKey, useQueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { restartActiveQueries } from '@/hooks/queries/restartQueries';
import { useInfiniteMessagesQuery, useChatQuery } from '@/hooks/queries/useChatQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useChatMachineId } from '@/store/machineOrigin';
import { useOnlineRemoteMachineIds } from '@/store/machineStore';
import type { Message } from '@/types/chat.types';

type ThreadReadStatus =
  | 'answered'
  // The chat answered but its models failed, so nothing can be sent
  | 'modelless'
  | 'waiting'
  // Nothing is being fetched and the chat shows outdated data or nothing
  | 'outdated'
  | 'unloaded';

export interface ThreadRead {
  status: ThreadReadStatus;
  retry: () => Promise<void>;
}

interface UseChatDataResult {
  currentChat: ReturnType<typeof useChatQuery>['data'];
  chatError: ReturnType<typeof useChatQuery>['error'];
  fetchedMessages: Message[];
  hasFetchedMessages: boolean;
  threadRead: ThreadRead;
  messagesQuery: ReturnType<typeof useInfiniteMessagesQuery>;
}

function threadReadStatus(
  chatQuery: ReturnType<typeof useChatQuery>,
  messagesQuery: ReturnType<typeof useInfiniteMessagesQuery>,
): ThreadReadStatus {
  const isReadingMessages = messagesQuery.isFetching && !messagesQuery.isFetchingNextPage;
  if (chatQuery.isFetching || isReadingMessages) return 'waiting';
  if (!messagesQuery.data) return 'unloaded';
  const isUnanswered =
    chatQuery.isError ||
    chatQuery.isPaused ||
    messagesQuery.isRefetchError ||
    messagesQuery.isPaused;
  return isUnanswered ? 'outdated' : 'answered';
}

export function useChatData(chatId: string | undefined): UseChatDataResult {
  const chatQuery = useChatQuery(chatId, { enabled: !!chatId });
  const messagesQuery = useInfiniteMessagesQuery(chatId);
  const queryClient = useQueryClient();
  const machineId = useChatMachineId(chatId);
  const onlineMachineIds = useOnlineRemoteMachineIds();

  useEffect(() => {
    if (!chatId) return;
    void queryClient.invalidateQueries({
      predicate: (query) => query.queryKey[1] === chatId && query.state.status === 'error',
    });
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
    const thread = [queryKeys.chat(chatId), queryKeys.messages(chatId)].map(hashKey);
    const shared = [[queryKeys.auth.user], queryKeys.machine.models(machineId)].map(hashKey);
    return restartActiveQueries(
      queryClient,
      ({ queryHash, state }) =>
        thread.includes(queryHash) || (shared.includes(queryHash) && state.status !== 'success'),
    );
  }, [chatId, machineId, queryClient]);
  const chatStatus = threadReadStatus(chatQuery, messagesQuery);
  const { isLoadingError: hasNoModels } = useModelsQuery({ machineId });
  const status = chatStatus === 'answered' && hasNoModels ? 'modelless' : chatStatus;
  const threadRead = useMemo(() => ({ status, retry }), [status, retry]);

  return {
    currentChat: chatQuery.data,
    chatError: chatQuery.error,
    fetchedMessages,
    hasFetchedMessages: fetchedMessages.length > 0,
    threadRead,
    messagesQuery,
  };
}
