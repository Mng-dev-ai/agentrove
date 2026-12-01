import { useCallback } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import type { Message } from '@/types/chat.types';
import { insertMessagesInCache } from '@/hooks/stream/cachePatch';

interface UseMessageCacheParams {
  chatId: string | undefined;
  queryClient: QueryClient;
}

// Optimistic message writes into the infinite-query pages for the current chatId only
// (cross-chat callers must use queryClient + target chatId directly).
export function useMessageCache({ chatId, queryClient }: UseMessageCacheParams) {
  // unshift into page 0 matches backend DESC ordering.
  const addMessageToCache = useCallback(
    (message: Message, userMessage?: Message) => {
      if (!chatId) return;

      insertMessagesInCache(queryClient, chatId, userMessage ? [userMessage, message] : [message]);
    },
    [chatId, queryClient],
  );

  return {
    addMessageToCache,
  };
}
