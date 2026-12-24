import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useQueryClient } from '@tanstack/react-query';
import { ChatSessionProvider } from '@/contexts/ChatSessionContext';
import { ChatInputMessageProvider } from '@/contexts/ChatInputMessageContext';
import { ChatCopiedMessageProvider } from '@/contexts/ChatCopiedMessageContext';
import type { ChatSessionState, ChatSessionActions } from '@/contexts/ChatSessionContextDefinition';
import { useChatStore } from '@/store/chatStore';
import { returnDraft, useDraftStore } from '@/store/draftStore';
import {
  useChatSettingsStore,
  DEFAULT_WORKTREE,
  DEFAULT_FAST_MODE,
} from '@/store/chatSettingsStore';
import { useChatStreaming } from '@/hooks/useChatStreaming';
import { usePermissionRequest } from '@/hooks/usePermissionRequest';
import { useElicitationRequest } from '@/hooks/useElicitationRequest';
import { useInitialPrompt } from '@/hooks/useInitialPrompt';
import { useContextUsageState } from '@/hooks/useContextUsageState';
import { useMessageInitialization } from '@/hooks/useMessageInitialization';
import { useModelSelection } from '@/hooks/queries/useModelQueries';
import type { ThreadRead } from '@/hooks/useChatData';
import { logger } from '@/utils/logger';
import type { Chat, Message } from '@/types/chat.types';
import type { useInfiniteMessagesQuery } from '@/hooks/queries/useChatQueries';

const EMPTY_FILES: File[] = [];

interface ChatSessionOrchestratorProps {
  chatId: string;
  currentChat: Chat | undefined;
  fetchedMessages: Message[];
  hasFetchedMessages: boolean;
  threadRead: ThreadRead;
  messagesQuery: ReturnType<typeof useInfiniteMessagesQuery>;
  useRouteInitialPrompt?: boolean;
  children: ReactNode;
}

export function ChatSessionOrchestrator({
  chatId,
  currentChat,
  fetchedMessages,
  hasFetchedMessages,
  threadRead,
  messagesQuery,
  useRouteInitialPrompt = true,
  children,
}: ChatSessionOrchestratorProps) {
  const queryClient = useQueryClient();

  const { attachedFiles, clearAttachedFilesForChat } = useChatStore(
    useShallow((state) => ({
      attachedFiles: state.attachedFilesByChat[chatId] ?? EMPTY_FILES,
      clearAttachedFilesForChat: state.clearAttachedFilesForChat,
    })),
  );

  const worktree = useChatSettingsStore(
    (state) => state.worktreeByChat[chatId] ?? DEFAULT_WORKTREE,
  );
  const baseBranch = useChatSettingsStore((state) => state.worktreeBaseBranchByChat[chatId]);
  const fastMode = useChatSettingsStore(
    (state) => state.fastModeByChat[chatId] ?? DEFAULT_FAST_MODE,
  );
  const { selectedModelId, selectedModel, selectModel } = useModelSelection({ chatId });

  const {
    initialPrompt,
    setInitialPrompt,
    initialPromptSent,
    setInitialPromptSent,
    initialPromptFromRoute,
    consumeRoutePrompt,
  } = useInitialPrompt();
  const effectiveInitialPrompt = useRouteInitialPrompt ? initialPrompt : null;
  const effectiveInitialPromptFromRoute = useRouteInitialPrompt ? initialPromptFromRoute : null;

  const { contextUsage, updateContextUsage } = useContextUsageState(
    chatId,
    currentChat,
    selectedModel?.context_window,
  );

  const {
    pendingRequest,
    isLoading: isPermissionLoading,
    error: permissionError,
    handlePermissionRequest,
    handleApprove,
    handleReject,
  } = usePermissionRequest(chatId);

  const {
    pendingRequest: pendingElicitation,
    isLoading: isElicitationLoading,
    error: elicitationError,
    handleElicitationRequest,
    handleElicitationDismissed,
    handleSubmit: handleElicitationSubmit,
    handleSkip: handleElicitationSkip,
    handleCancel: handleElicitationCancel,
  } = useElicitationRequest(chatId);

  const streamingState = useChatStreaming({
    chatId,
    currentChat,
    fetchedMessages,
    hasFetchedMessages,
    isInitialLoading: messagesQuery.isLoading || threadRead.messagesUnconfirmed,
    queryClient,
    onContextUsageUpdate: updateContextUsage,
    selectedModelId,
    worktree,
    baseBranch,
    fastMode,
    onPermissionRequest: handlePermissionRequest,
    onElicitationRequest: handleElicitationRequest,
    onElicitationDismissed: handleElicitationDismissed,
  });

  const { messages, sendMessage, isLoading, isStreaming, wasAborted, setMessages } = streamingState;

  const [messagesConfirmed, setMessagesConfirmed] = useState(true);
  useMessageInitialization({
    fetchedMessages,
    messagesUnconfirmed: threadRead.messagesUnconfirmed,
    chatId,
    selectedModelId,
    initialPromptFromRoute: effectiveInitialPromptFromRoute,
    initialPromptSent,
    wasAborted,
    attachedFiles,
    isLoading,
    isStreaming,
    setMessages,
    setMessagesConfirmed,
    setInitialPrompt,
  });
  // Ends a commit later than the read does: the initialization above has then put the messages
  // in place for the final model, and can't replace the one being sent
  const [sendHeld, setSendHeld] = useState(threadRead.sendHeld);
  useEffect(() => setSendHeld(threadRead.sendHeld), [threadRead.sendHeld]);

  const initialPromptActionsRef = useRef({
    sendMessage,
    chatId,
    attachedFiles,
    setInitialPromptSent,
    consumeRoutePrompt,
    clearAttachedFilesForChat,
  });
  initialPromptActionsRef.current = {
    sendMessage,
    chatId,
    attachedFiles,
    setInitialPromptSent,
    consumeRoutePrompt,
    clearAttachedFilesForChat,
  };

  useEffect(() => {
    if (
      effectiveInitialPrompt &&
      messages.length === 1 &&
      !isLoading &&
      !isStreaming &&
      !initialPromptSent &&
      !messagesQuery.isLoading &&
      !hasFetchedMessages
    ) {
      const {
        sendMessage: send,
        chatId: cid,
        attachedFiles: files,
        setInitialPromptSent: setSent,
        consumeRoutePrompt: consumePrompt,
        clearAttachedFilesForChat: clearFiles,
      } = initialPromptActionsRef.current;
      const userMessage = messages[0];
      const { openReturn, closeReturn } = useDraftStore.getState();
      const ticket = openReturn(cid);
      send(effectiveInitialPrompt, cid, userMessage, files)
        .then(() => closeReturn(ticket))
        .catch((error: unknown) => {
          logger.error('Failed to send first message', 'ChatSessionOrchestrator', error);
          if (closeReturn(ticket)) {
            returnDraft(
              cid,
              { text: effectiveInitialPrompt, files, selections: [] },
              { id: userMessage.id, prompt: effectiveInitialPrompt },
            );
          }
        });
      setSent(true);
      consumePrompt();
      clearFiles(cid);
    }
  }, [
    effectiveInitialPrompt,
    messages,
    isLoading,
    isStreaming,
    initialPromptSent,
    messagesQuery.isLoading,
    hasFetchedMessages,
  ]);

  const prevChatIdForPromptRef = useRef(chatId);
  if (prevChatIdForPromptRef.current !== chatId) {
    prevChatIdForPromptRef.current = chatId;
    setInitialPromptSent(false);
  }

  const { checkFailed, retryCheck } = streamingState;
  const sessionRead = useMemo<ThreadRead>(
    () => ({
      ...threadRead,
      sendHeld,
      status:
        checkFailed && (threadRead.status === 'answered' || threadRead.status === 'truncated')
          ? 'outdated'
          : threadRead.status,
      retry: () => {
        retryCheck();
        return threadRead.retry();
      },
    }),
    [checkFailed, retryCheck, threadRead, sendHeld],
  );
  const isAwaitingMessages = !messagesQuery.data && threadRead.status === 'waiting';
  const chatSessionState = useMemo<ChatSessionState>(
    () => ({
      messages,
      messagesConfirmed,
      isLoading,
      isStreaming,
      isInitialLoading: isAwaitingMessages || (hasFetchedMessages && messages.length === 0),
      threadRead: sessionRead,
      pendingUserMessageId: streamingState.pendingUserMessageId,
      attachedFiles: streamingState.inputFiles,
      selectedModelId,
      contextUsage,
      hasNextPage: messagesConfirmed && messagesQuery.hasNextPage,
      isFetchingNextPage: messagesQuery.isFetchingNextPage,
      pendingPermissionRequest: pendingRequest,
      isPermissionLoading,
      permissionError,
      pendingElicitationRequest: pendingElicitation,
      isElicitationLoading,
      elicitationError,
    }),
    [
      messages,
      messagesConfirmed,
      streamingState.pendingUserMessageId,
      streamingState.inputFiles,
      isLoading,
      isStreaming,
      isAwaitingMessages,
      hasFetchedMessages,
      sessionRead,
      messagesQuery.hasNextPage,
      messagesQuery.isFetchingNextPage,
      selectedModelId,
      contextUsage,
      pendingRequest,
      isPermissionLoading,
      permissionError,
      pendingElicitation,
      isElicitationLoading,
      elicitationError,
    ],
  );

  const chatSessionActions = useMemo<ChatSessionActions>(
    () => ({
      onSubmit: streamingState.handleMessageSend,
      onStopStream: streamingState.handleStop,
      onAttach: streamingState.setInputFiles,
      onModelChange: selectModel,
      fetchNextPage: messagesQuery.fetchNextPage,
      onPermissionApprove: handleApprove,
      onPermissionReject: handleReject,
      onElicitationSubmit: handleElicitationSubmit,
      onElicitationSkip: handleElicitationSkip,
      onElicitationCancel: handleElicitationCancel,
    }),
    [
      streamingState.handleMessageSend,
      streamingState.handleStop,
      streamingState.setInputFiles,
      selectModel,
      messagesQuery.fetchNextPage,
      handleApprove,
      handleReject,
      handleElicitationSubmit,
      handleElicitationSkip,
      handleElicitationCancel,
    ],
  );

  return (
    <ChatSessionProvider state={chatSessionState} actions={chatSessionActions}>
      <ChatCopiedMessageProvider
        copiedMessageId={streamingState.copiedMessageId}
        onCopy={streamingState.handleCopy}
      >
        <ChatInputMessageProvider
          inputMessage={streamingState.inputMessage}
          setInputMessage={streamingState.setInputMessage}
        >
          {children}
        </ChatInputMessageProvider>
      </ChatCopiedMessageProvider>
    </ChatSessionProvider>
  );
}
