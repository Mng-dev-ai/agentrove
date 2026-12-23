import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, SetStateAction } from 'react';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useServerReachability } from '@/hooks/queries/useAuthQueries';
import { queryClient } from '@/lib/queryClient';
import { logger } from '@/utils/logger';
import { syncChatStatus } from '@/services/chatStatusSync';
import { chatStorage } from '@/utils/storage';
import { useStreamStore } from '@/store/streamStore';
import { pruneIfStillOrphan } from '@/utils/activeStreams';
import { useChatMachineId } from '@/store/machineOrigin';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { Message } from '@/types/chat.types';
import type { StreamState } from '@/types/stream.types';

interface UseStreamReconnectResult {
  // Whether a turn is running is unknown until a check answers
  checkFailed: boolean;
  retryCheck: () => void;
}

interface UseStreamReconnectParams {
  chatId: string | undefined;
  fetchedMessages: Message[];
  hasFetchedMessages: boolean;
  isInitialLoading: boolean;
  streamState: StreamState;
  currentMessageId: string | null;
  wasAborted: boolean;
  selectedModelId: string | null | undefined;
  setStreamState: Dispatch<SetStateAction<StreamState>>;
  setCurrentMessageId: Dispatch<SetStateAction<string | null>>;
  setMessages: Dispatch<SetStateAction<Message[]>>;
  addMessageToCache: (message: Message) => void;
  replayStream: (messageId: string, afterSeq?: number) => Promise<string>;
}

function findLastAssistantMessage(messages: Message[]): Message | undefined {
  return [...messages].reverse().find((message) => message.role === 'assistant');
}

// On chat entry: poll active task, resume SSE from the message's snapshot seq.
export function useStreamReconnect({
  chatId,
  fetchedMessages,
  hasFetchedMessages,
  isInitialLoading,
  streamState,
  currentMessageId,
  wasAborted,
  selectedModelId,
  setStreamState,
  setCurrentMessageId,
  setMessages,
  addMessageToCache,
  replayStream,
}: UseStreamReconnectParams): UseStreamReconnectResult {
  const [check, setCheck] = useState<'none' | 'pending' | 'failed'>('none');
  const [attempt, setAttempt] = useState(0);
  const retryCheck = useCallback(() => setAttempt((current) => current + 1), []);
  const announcedMessageId = useStreamStore(
    (state) => state.activeStreamMetadata.find((stream) => stream.chatId === chatId)?.messageId,
  );
  const fetchedMessagesRef = useRef(fetchedMessages);
  fetchedMessagesRef.current = fetchedMessages;
  const refetchedMessageIdRef = useRef<string | null>(null);
  const selectedModelIdRef = useRef(selectedModelId);
  selectedModelIdRef.current = selectedModelId;

  useEffect(() => {
    setCheck('none');
    if (!chatId || isInitialLoading || !hasFetchedMessages) return;
    if (streamState !== 'idle' || currentMessageId || wasAborted) return;

    let cancelled = false;

    const reconnectToActiveStream = async () => {
      try {
        if (useStreamStore.getState().getStreamByChat(chatId)) return;

        setCheck('pending');
        const status = await syncChatStatus(chatId, () => !cancelled);
        if (cancelled) return;
        setCheck('none');

        if (!status?.has_active_task) {
          if (pruneIfStillOrphan(chatId, false) || !status) return;
          // The turn ended after the page was read
          const lastReply = findLastAssistantMessage(fetchedMessagesRef.current);
          if (
            lastReply?.stream_status === 'in_progress' &&
            refetchedMessageIdRef.current !== lastReply.id
          ) {
            refetchedMessageIdRef.current = lastReply.id;
            void queryClient.invalidateQueries({ queryKey: queryKeys.messages(chatId) });
          }
          return;
        }

        const targetMessageId =
          status.message_id || findLastAssistantMessage(fetchedMessagesRef.current)?.id;
        if (!targetMessageId) return;

        setStreamState('streaming');
        setCurrentMessageId(targetMessageId);

        const messages = fetchedMessagesRef.current;
        const existingMessage = messages.find((msg) => msg.id === targetMessageId);
        const messageExists = existingMessage != null;

        // Replay from the message's own last_seq — stored cursors can be ahead and would skip events.
        const snapshotSeq = Number(existingMessage?.last_seq);
        const replayAfterSeq = Number.isFinite(snapshotSeq) && snapshotSeq > 0 ? snapshotSeq : 0;
        if (replayAfterSeq > 0) {
          chatStorage.setEventId(chatId, String(replayAfterSeq));
        } else {
          chatStorage.removeEventId(chatId);
        }

        // Placeholder so replay has a target when the message was created off-screen.
        if (!messageExists) {
          const placeholderMessage: Message = {
            id: targetMessageId,
            chat_id: chatId,
            role: 'assistant',
            content_text: '',
            content_render: { events: [] },
            last_seq: status.last_seq ?? 0,
            active_stream_id: status.stream_id ?? null,
            stream_status: 'in_progress',
            created_at: new Date().toISOString(),
            model_id: selectedModelIdRef.current || '',
            is_bot: true,
            duration_ms: null,
            attachments: [],
            checkpoint_id: null,
            tool_results_omitted: false,
          };
          addMessageToCache(placeholderMessage);
          setMessages((prev) => [...prev, placeholderMessage]);
        }

        // Failures surface via onError (no sync throw from shared connection register).
        await replayStream(targetMessageId, replayAfterSeq);
      } catch (checkError) {
        logger.error('Active task check failed', 'useStreamReconnect', checkError);
        if (!cancelled) setCheck('failed');
      }
    };

    const timeoutId = setTimeout(reconnectToActiveStream, 100);
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
    };
  }, [
    chatId,
    attempt,
    announcedMessageId,
    currentMessageId,
    hasFetchedMessages,
    isInitialLoading,
    replayStream,
    streamState,
    wasAborted,
    addMessageToCache,
    setStreamState,
    setCurrentMessageId,
    setMessages,
  ]);

  const { isUnreachable } = useServerReachability();
  const isLocal = useChatMachineId(chatId) === LOCAL_MACHINE_ID;
  const wasUnreachableRef = useRef(isUnreachable);
  useEffect(() => {
    const isBack = wasUnreachableRef.current && !isUnreachable;
    wasUnreachableRef.current = isUnreachable;
    // A check still pending was sent while the server was unreachable
    if (isBack && isLocal && check !== 'none') retryCheck();
  }, [check, isLocal, isUnreachable, retryCheck]);

  return { checkFailed: check === 'failed', retryCheck };
}
