import { useCallback, useEffect, useMemo, useRef } from 'react';
import { hashKey, useQueryClient, type Query, type UseQueryResult } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { restartUnansweredQueries } from '@/hooks/queries/restartQueries';
import { useChatQuery, useInfiniteMessagesQuery } from '@/hooks/queries/useChatQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useSettingsForChatQuery } from '@/hooks/queries/useSettingsQueries';
import { useLaunchGateStore, useLaunchSettled } from '@/store/launchGateStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { useOnlineRemoteMachineIds } from '@/store/machineStore';
import type { Message } from '@/types/chat.types';
import { isChatRefused, isNotFoundError } from '@/types/errors.types';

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

export interface SendFailure {
  kind: 'gone' | 'read' | 'settings';
  // Tells a settings read that failed again from the failure before it
  settingsFailures: number;
}

export interface ThreadRead {
  status: ThreadReadStatus;
  // A failed read is being repeated
  isRetrying: boolean;
  // The messages are a saved copy the server hasn't answered yet
  messagesUnconfirmed: boolean;
  // A saved copy was shown, and something a send needs hasn't answered yet
  sendHeld: boolean;
  // Why a held send can't go out
  sendFailure: SendFailure | null;
  // Requests what a held send waits for; false when the settings can't be read now
  prepareSend: () => boolean;
  // The server refused the chat: it was deleted
  isGone: boolean;
  retry: () => Promise<unknown>;
}

interface UseChatDataResult {
  currentChat: ReturnType<typeof useChatQuery>['data'];
  fetchedMessages: Message[];
  hasFetchedMessages: boolean;
  threadRead: ThreadRead;
  messagesQuery: ReturnType<typeof useInfiniteMessagesQuery>;
}

// Messages queries that showed a saved copy, until everything a send needs has answered.
// Outside the hook: a pane can remount before then.
const copiedQueries = new WeakSet<Query>();

// Not the query's status: without data that goes back to pending as soon as a retry starts
const lastReadFailed = (query: { errorUpdatedAt: number; dataUpdatedAt: number }): boolean =>
  query.errorUpdatedAt > query.dataUpdatedAt;

const hasReadStopped = (query: UseQueryResult): boolean =>
  query.isPaused || (lastReadFailed(query) && !query.isFetching);
// Older data doesn't count while it is read again, or once that failed
const isCurrent = (query: UseQueryResult): boolean =>
  !!query.data && !query.isFetching && !hasReadStopped(query);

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
  const messagesUnconfirmed = !!messagesQuery.data && messagesQuery.dataUpdatedAt === 0;
  const cachedQuery = queryClient.getQueryCache().find({ queryKey: queryKeys.messages(chatId) });
  if (cachedQuery && messagesUnconfirmed) copiedQueries.add(cachedQuery);
  const copyShown = !!cachedQuery && copiedQueries.has(cachedQuery);
  const modelsQuery = useModelsQuery({ machineId });
  const chatFailed = chatQuery.isPaused || lastReadFailed(chatQuery);
  const messagesFailed =
    messagesQuery.isPaused ||
    (lastReadFailed(messagesQuery) && messagesQuery.dataUpdatedAt === outdatedReadAtRef.current);
  // Older models are enough to show, but not for a held send
  const modelsFailed = (copyShown || !modelsQuery.data) && lastReadFailed(modelsQuery);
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
  const settingsQuery = useSettingsForChatQuery(chatId, useLaunchSettled());
  const settingsStopped = hasReadStopped(settingsQuery);
  const sendHeld =
    messagesUnconfirmed ||
    (copyShown && (!isCurrent(chatQuery) || !isCurrent(modelsQuery) || !isCurrent(settingsQuery)));
  if (cachedQuery && !sendHeld) copiedQueries.delete(cachedQuery);
  // failureReason is set before the automatic retry
  const isGone =
    isNotFoundError(chatQuery.error) ||
    (messagesUnconfirmed && isChatRefused(messagesQuery.failureReason));
  // Not from the status, which stays waiting while any first read is open
  const readFailed =
    (messagesUnconfirmed && hasReadStopped(messagesQuery)) ||
    hasReadStopped(chatQuery) ||
    hasReadStopped(modelsQuery);
  let failureKind: SendFailure['kind'] | null = null;
  if (sendHeld && isGone) failureKind = 'gone';
  else if (sendHeld && readFailed) failureKind = 'read';
  else if (sendHeld && settingsStopped) failureKind = 'settings';
  const settingsFailures = settingsQuery.errorUpdateCount;
  const sendFailure = useMemo(
    () => failureKind && { kind: failureKind, settingsFailures },
    [failureKind, settingsFailures],
  );
  const { refetch: refetchSettings, isStale: areSettingsStale } = settingsQuery;
  const prepareSend = useCallback(() => {
    useLaunchGateStore.getState().release();
    // Nothing else reads stale settings again when the page only switches chats
    if (!settingsStopped && !areSettingsStale) return true;
    void refetchSettings({ cancelRefetch: false });
    const settings = queryClient.getQueryState(queryKeys.machine.settings(machineId));
    return settings?.fetchStatus !== 'paused';
  }, [settingsStopped, areSettingsStale, refetchSettings, queryClient, machineId]);
  const { fetchNextPage } = messagesQuery;
  const threadRead = useMemo(
    () => ({
      status,
      isRetrying,
      messagesUnconfirmed,
      sendHeld,
      sendFailure,
      prepareSend,
      isGone,
      retry: status === 'truncated' ? fetchNextPage : retry,
    }),
    [
      status,
      isRetrying,
      messagesUnconfirmed,
      sendHeld,
      sendFailure,
      prepareSend,
      isGone,
      fetchNextPage,
      retry,
    ],
  );

  return {
    currentChat: chatQuery.data,
    fetchedMessages,
    hasFetchedMessages: fetchedMessages.length > 0,
    threadRead,
    messagesQuery,
  };
}
