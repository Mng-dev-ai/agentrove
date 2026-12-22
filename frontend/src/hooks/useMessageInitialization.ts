import { useEffect, useRef } from 'react';
import { detectFileType } from '@/utils/fileTypes';
import { createInitialMessage } from '@/utils/message';
import { chatStorage } from '@/utils/storage';
import { isBrowserObjectUrl } from '@/utils/attachmentUrl';
import { insertMessagesById } from '@/hooks/stream/messageUpdates';
import type { Message } from '@/types/chat.types';

interface UseMessageInitializationParams {
  fetchedMessages: Message[];
  chatId: string | undefined;
  selectedModelId: string | null | undefined;
  initialPromptFromRoute: string | null;
  initialPromptSent: boolean;
  wasAborted: boolean;
  attachedFiles: File[];
  isLoading: boolean;
  isStreaming: boolean;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
  setInitialPrompt: (prompt: string) => void;
}

function normalizeMessage(msg: Message): Message {
  const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
  const processedAttachments = attachments.map((attachment) => {
    const fileType = detectFileType(
      attachment.filename || '',
      attachment.file_type === 'image' ? 'image/jpeg' : undefined,
    );

    return { ...attachment, file_type: fileType };
  });

  return {
    id: msg.id,
    chat_id: msg.chat_id,
    content_text: msg.content_text,
    content_render: msg.content_render,
    last_seq: msg.last_seq,
    active_stream_id: msg.active_stream_id,
    stream_status: msg.stream_status,
    role: msg.role,
    is_bot: msg.role === 'assistant',
    attachments: processedAttachments,
    created_at: msg.created_at,
    model_id: msg.model_id,
    duration_ms: msg.duration_ms,
    checkpoint_id: msg.checkpoint_id,
    tool_results_omitted: msg.tool_results_omitted,
    unconfirmed_terminal: msg.unconfirmed_terminal,
  };
}

function settleLocallyEndedTurns(local: Message[], fetched: Message[]): Message[] {
  const settledRow = (message: Message) =>
    message.unconfirmed_terminal
      ? fetched.find(
          (update) =>
            update.id === message.id &&
            update.stream_status !== 'in_progress' &&
            !update.unconfirmed_terminal,
        )
      : undefined;
  if (!local.some(settledRow)) return local;
  return local.map((message) => {
    const update = settledRow(message);
    return update ? normalizeMessage(update) : message;
  });
}

function settleFinishedTurns(local: Message[], fetched: Message[]): Message[] {
  const fetchedById = new Map(fetched.map((message) => [message.id, message]));
  let changed = false;
  const settled = local.map((message) => {
    const update = fetchedById.get(message.id);
    if (
      message.stream_status !== 'in_progress' ||
      !update ||
      update.stream_status === 'in_progress'
    )
      return message;
    changed = true;
    return normalizeMessage(update);
  });
  return changed ? settled : local;
}

function addFetchedAttachments(local: Message[], fetched: Message[]): Message[] {
  const fetchedById = new Map(fetched.map((message) => [message.id, message]));
  let changed = false;
  const merged = local.map((message) => {
    const update = fetchedById.get(message.id);
    if (message.role !== 'assistant' || !update) return message;
    const localIds = new Set(message.attachments.map(({ id }) => id));
    if (update.attachments.every(({ id }) => localIds.has(id))) return message;
    changed = true;
    const missing = normalizeMessage(update).attachments.filter(({ id }) => !localIds.has(id));
    return { ...message, attachments: [...message.attachments, ...missing] };
  });
  return changed ? merged : local;
}

// Normalize fetched messages into local state; inject synthetic user msg for route initial prompts.
export function useMessageInitialization({
  fetchedMessages,
  chatId,
  selectedModelId,
  initialPromptFromRoute,
  initialPromptSent,
  wasAborted,
  attachedFiles,
  isLoading,
  isStreaming,
  setMessages,
  setInitialPrompt,
}: UseMessageInitializationParams) {
  const initializedChatRef = useRef<string | undefined>(undefined);
  const lastMergedKeyRef = useRef<string | undefined>(undefined);

  useEffect(() => {
    if (!fetchedMessages || !chatId) return;

    if (wasAborted) {
      setMessages((prev) => addFetchedAttachments(prev, fetchedMessages));
      return;
    }

    if (isLoading || (isStreaming && initializedChatRef.current === chatId)) {
      const fetchedKey = `${chatId}:${fetchedMessages
        .map(
          ({ id, stream_status, attachments }) =>
            `${id}:${stream_status}:${attachments.map((attachment) => attachment.id).join('|')}`,
        )
        .join(',')}`;
      if (lastMergedKeyRef.current === fetchedKey) return;
      lastMergedKeyRef.current = fetchedKey;
      setMessages((prev) => {
        const settled = addFetchedAttachments(
          settleFinishedTurns(prev, fetchedMessages),
          fetchedMessages,
        );
        const existingIds = new Set(prev.map((message) => message.id));
        if (fetchedMessages.every((message) => existingIds.has(message.id))) return settled;
        const incoming = fetchedMessages.map((message) =>
          existingIds.has(message.id) ? message : normalizeMessage(message),
        );
        return insertMessagesById(settled, incoming);
      });
      return;
    }

    lastMergedKeyRef.current = undefined;
    const normalizedMessages = fetchedMessages.map(normalizeMessage);

    // Persist the highest seq from fetched messages so stream reconnection
    // (useStreamReconnect) can resume from the correct cursor on page refresh.
    const latestKnownSeq = normalizedMessages.reduce((maxSeq, message) => {
      const seq = Number(message.last_seq);
      return Number.isFinite(seq) && seq > maxSeq ? seq : maxSeq;
    }, 0);
    if (latestKnownSeq > 0) {
      chatStorage.setEventId(chatId, String(latestKnownSeq));
    }

    if (
      initialPromptFromRoute &&
      initializedChatRef.current !== chatId &&
      normalizedMessages.length === 0 &&
      !initialPromptSent &&
      selectedModelId
    ) {
      initializedChatRef.current = chatId;
      const initialMessage = createInitialMessage(
        initialPromptFromRoute,
        attachedFiles,
        selectedModelId,
        chatId,
      );
      setMessages([initialMessage]);
      setInitialPrompt(initialPromptFromRoute);
    } else if (normalizedMessages.length > 0) {
      initializedChatRef.current = chatId;
      if (isStreaming) {
        setMessages((prev) => insertMessagesById(prev, normalizedMessages));
      } else {
        setMessages((prev) => {
          const existingById = new Map(prev.map((message) => [message.id, message]));
          return normalizedMessages.map((message) => {
            const existing = existingById.get(message.id);
            return message.role === 'user' &&
              existing?.attachments.some(
                (attachment) =>
                  attachment.file_url instanceof File || isBrowserObjectUrl(attachment.file_url),
              )
              ? { ...message, attachments: existing.attachments }
              : message;
          });
        });
      }
    }
  }, [
    fetchedMessages,
    chatId,
    selectedModelId,
    initialPromptSent,
    wasAborted,
    initialPromptFromRoute,
    attachedFiles,
    isLoading,
    isStreaming,
    setMessages,
    setInitialPrompt,
  ]);

  // Not gated on wasAborted: a turn ended by Stop settles only from a fetched page.
  useEffect(() => {
    setMessages((prev) => settleLocallyEndedTurns(prev, fetchedMessages));
  }, [fetchedMessages, setMessages]);
}
