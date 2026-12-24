import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { findMessageInCache } from '@/hooks/stream/cachePatch';
import type { SendFailure } from '@/hooks/useChatData';
import { useChatSettings } from '@/hooks/useChatSettings';
import { hasUnsentInput } from '@/hooks/useInputState';
import toast from 'react-hot-toast';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useStreamStore } from '@/store/streamStore';
import { fetchAutoSteerQueuedMessages } from '@/hooks/queries/useSettingsQueries';
import { chatMachineId } from '@/store/machineOrigin';
import { returnDraft, useDraftStore, type Draft } from '@/store/draftStore';
import { useMessageQueueStore } from '@/store/messageQueueStore';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { buildComposerPrompt, formatComposerSelections } from '@/utils/composerSelections';
import { toastDeletedChat } from '@/components/chat/message-input/deletedChatToast';
import { coercePermissionModeForAgent } from '@/components/chat/permission-mode-selector/permissionModes';
import { coerceThinkingModeForAgent } from '@/components/chat/thinking-mode-selector/thinkingModes';
import {
  useChatSettingsStore,
  DEFAULT_WORKTREE,
  DEFAULT_FAST_MODE,
} from '@/store/chatSettingsStore';
import { resolvePersona } from '@/utils/settings';
import { isUploadedVideoFile } from '@/utils/fileTypes';
import { isImeComposing, isSubmitEnter } from '@/utils/keyboard';
import { useTokenDeleteKeyDown } from '@/hooks/useComposerTokens';
import {
  sideQuestionErrorMessage,
  sideQuestionIntent,
  startSideQuestion,
} from '@/utils/sideQuestion';
import { unsentMessagesStorage } from '@/utils/storage';
import type { Persona } from '@/types/user.types';
import type { AgentKind, Chat, Model } from '@/types/chat.types';

const NOT_SENT = "Message not sent. It's still in the composer.";

// A held send the user asked for: this content goes out by itself once the hold ends
interface AcceptedSend {
  draft: Draft | undefined;
  selections: ComposerSelection[];
  wasArchived: boolean;
}

interface UseInputSubmitOptions {
  disabled: boolean;
  sendHeld: boolean;
  sendFailure: SendFailure | null;
  prepareSend: () => boolean;
  isReplying: boolean;
  hasContent: boolean;
  onSubmit: (e: React.FormEvent) => void;
  isEnhancing: boolean;
  isRecording: boolean;
  videosReady: boolean;
  isStreaming: boolean;
  onStopStream?: () => void;
  isLoading: boolean;
  chatId?: string;
  chat: Chat | undefined;
  chatModel: Model | undefined;
  selectedModelId: string;
  selectedModel: Model | undefined;
  agentKind: AgentKind;
  personas: Persona[];
  attachedSelections: ComposerSelection[];
  attachedFiles: File[] | null;
  messageRef: RefObject<string>;
  setMessage: (value: string) => void;
  onAttach?: Dispatch<SetStateAction<File[]>>;
  formRef: RefObject<HTMLFormElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  handleMentionKeyDown: (e: React.KeyboardEvent<Element>) => boolean;
  handleSlashCommandKeyDown: (e: React.KeyboardEvent<Element>) => boolean;
}

// Submit/stop/queue logic plus the keyboard wiring around it — Enter-to-send,
// suggestion-aware key handling, token-pill deletion, and selection removal.
export function useInputSubmit({
  disabled,
  sendHeld,
  sendFailure,
  prepareSend,
  isReplying,
  hasContent,
  onSubmit,
  isEnhancing,
  isRecording,
  videosReady,
  isStreaming,
  onStopStream,
  isLoading,
  chatId,
  chat,
  chatModel,
  selectedModelId,
  selectedModel,
  agentKind,
  personas,
  attachedSelections,
  attachedFiles,
  messageRef,
  setMessage,
  onAttach,
  formRef,
  textareaRef,
  handleMentionKeyDown,
  handleSlashCommandKeyDown,
}: UseInputSubmitOptions) {
  const queryClient = useQueryClient();
  const { permissionMode, thinkingMode, persona } = useChatSettings(chatId);
  const sideQuestionPendingRef = useRef(false);
  const draft = useDraftStore((state) => (chatId ? state.drafts[chatId] : undefined));
  const isArchived = !!chat?.archived_at;
  const [accepted, setAcceptedState] = useState<AcceptedSend | null>(null);
  // Cleared before anything reacts to an ending, so each acceptance ends once
  const acceptedRef = useRef<AcceptedSend | null>(null);
  const setAccepted = useCallback(
    (next: AcceptedSend | null) => {
      acceptedRef.current = next;
      setAcceptedState(next);
      if (!chatId) return;
      if (next?.draft?.text) unsentMessagesStorage.write(chatId, next.draft.text);
      else unsentMessagesStorage.remove(chatId);
    },
    [chatId],
  );
  const isSending =
    !!accepted && accepted.draft === draft && accepted.selections === attachedSelections;

  const accept = useCallback(() => {
    if (acceptedRef.current) return;
    if (sendFailure?.kind === 'read' || sendFailure?.kind === 'gone') return;
    if (!prepareSend()) {
      toast.error(NOT_SENT);
      return;
    }
    setAccepted({ draft, selections: attachedSelections, wasArchived: isArchived });
  }, [sendFailure, prepareSend, setAccepted, draft, attachedSelections, isArchived]);

  const handleSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      if (disabled || isEnhancing) return;
      if (!hasContent || isRecording || !videosReady) return;
      if (sendHeld) {
        accept();
        return;
      }

      onSubmit(event);
    },
    [disabled, isEnhancing, hasContent, isRecording, videosReady, sendHeld, accept, onSubmit],
  );

  const submitOrStop = useCallback(
    (stopStarting = true, queues = isStreaming) => {
      if (isStreaming && !hasContent) {
        onStopStream?.();
        return;
      }

      if (disabled || isEnhancing) return;

      if (isRecording || !videosReady) {
        if (stopStarting && isLoading && !isStreaming) onStopStream?.();
        return;
      }

      if (sendHeld) {
        if (hasContent) accept();
        return;
      }

      const { getDraft, openReturn, closeReturn } = useDraftStore.getState();
      const sideQuestion = sideQuestionIntent(messageRef.current, chat, chatModel);
      if (sideQuestion) {
        if (sideQuestion.kind === 'refuse') toast.error(sideQuestion.message);
        if (sideQuestion.kind !== 'ask' || sideQuestionPendingRef.current) return;
        const text = messageRef.current;
        const parentChatId = sideQuestion.chat.id;
        const sideAgentKind = sideQuestion.model.agent_kind;
        const sentFiles = attachedFiles ?? [];
        const sentSelections = attachedSelections;
        const ticket = openReturn(parentChatId);
        sideQuestionPendingRef.current = true;
        onAttach?.([]);
        void startSideQuestion(
          sideQuestion,
          {
            prompt: formatComposerSelections(sentSelections, sideQuestion.question),
            attachedFiles,
          },
          {
            permissionMode: coercePermissionModeForAgent(permissionMode, sideAgentKind),
            thinkingMode: coerceThinkingModeForAgent(
              thinkingMode,
              sideAgentKind,
              sideQuestion.model,
            ),
            personaName: resolvePersona(persona, personas),
          },
        )
          .then(() => {
            closeReturn(ticket);
            if (getDraft(parentChatId).text === text) setMessage('');
            const uiStore = useUIStore.getState();
            const current = uiStore.composerSelectionsByChat[parentChatId] ?? [];
            for (let index = current.length - 1; index >= 0; index -= 1) {
              if (sentSelections.includes(current[index])) {
                uiStore.removeComposerSelection(parentChatId, index);
              }
            }
          })
          .catch((error: unknown) => {
            if (closeReturn(ticket)) {
              returnDraft(parentChatId, { text: '', files: sentFiles, selections: [] });
            }
            toast.error(sideQuestionErrorMessage(error));
          })
          .finally(() => {
            sideQuestionPendingRef.current = false;
          });
        return;
      }

      if (queues && hasContent && chatId) {
        // Fire-and-forget queue + clear draft — guard model or the message is lost.
        if (!selectedModelId) {
          toast.error('Please select an AI model');
          return;
        }
        const settings = useChatSettingsStore.getState();
        const effectivePermissionMode = coercePermissionModeForAgent(permissionMode, agentKind);
        const effectiveThinkingMode = coerceThinkingModeForAgent(
          thinkingMode,
          agentKind,
          selectedModel,
        );
        const worktree = settings.worktreeByChat[chatId] ?? DEFAULT_WORKTREE;
        const baseBranch = settings.worktreeBaseBranchByChat[chatId];
        const fastMode = settings.fastModeByChat[chatId] ?? DEFAULT_FAST_MODE;
        const validPersona = resolvePersona(persona, personas);
        const text = messageRef.current;
        const sentFiles = attachedFiles ?? [];
        const fullMessage = buildComposerPrompt(attachedSelections, text.trim(), sentFiles);
        const ticket = openReturn(chatId);
        void fetchAutoSteerQueuedMessages(queryClient, chatMachineId(chatId))
          .then(async (autoSteer) => {
            const sendNow = autoSteer && !sentFiles.some(isUploadedVideoFile);
            const result = await useMessageQueueStore
              .getState()
              .queueMessage(chatId, fullMessage, selectedModelId, {
                permissionMode: effectivePermissionMode,
                thinkingMode: effectiveThinkingMode,
                worktree,
                baseBranch,
                fastMode,
                selectedPersonaName: validPersona,
                files: attachedFiles ?? undefined,
                sendNow,
              });
            closeReturn(ticket);
            if (result.send_now_failed) {
              void useMessageQueueStore.getState().fetchQueue(chatId);
            }
            if (sendNow && !useStreamStore.getState().getStreamByChat(chatId)) {
              void queryClient.invalidateQueries({ queryKey: queryKeys.messages(chatId) });
            }
          })
          .catch((error: unknown) => {
            if (closeReturn(ticket)) {
              returnDraft(chatId, { text, files: sentFiles, selections: attachedSelections });
            }
            toast.error(error instanceof Error ? error.message : 'Failed to send message');
          });
        setMessage('');
        onAttach?.([]);
        if (attachedSelections.length > 0) useUIStore.getState().clearComposerSelections(chatId);
        return;
      }

      if (isLoading) {
        if (stopStarting) onStopStream?.();
        return;
      }

      if (!hasContent) return;

      const formElement = formRef.current;
      if (formElement && typeof formElement.requestSubmit === 'function') {
        formElement.requestSubmit();
        return;
      }

      const formEvent = new Event('submit', {
        bubbles: true,
        cancelable: true,
      }) as unknown as React.FormEvent;
      onSubmit(formEvent);
    },
    [
      disabled,
      sendHeld,
      accept,
      isEnhancing,
      hasContent,
      isRecording,
      videosReady,
      isLoading,
      isStreaming,
      onStopStream,
      onSubmit,
      chatId,
      chat,
      chatModel,
      attachedFiles,
      attachedSelections,
      setMessage,
      onAttach,
      agentKind,
      selectedModelId,
      selectedModel,
      personas,
      permissionMode,
      thinkingMode,
      persona,
      formRef,
      messageRef,
      queryClient,
    ],
  );

  // The answer to a send can be lost: its draft comes back though the server has the message
  const clearIfDelivered = useCallback((): boolean => {
    if (!chatId) return false;
    const { sendIdFor, openReturn, closeReturn } = useDraftStore.getState();
    const files = attachedFiles ?? [];
    const prompt = buildComposerPrompt(attachedSelections, messageRef.current, files);
    const sendId = sendIdFor(chatId, prompt, files);
    if (!sendId || !findMessageInCache(queryClient, chatId, sendId)) return false;
    closeReturn(openReturn(chatId));
    setMessage('');
    onAttach?.([]);
    useUIStore.getState().clearComposerSelections(chatId);
    return true;
  }, [chatId, attachedFiles, attachedSelections, messageRef, queryClient, setMessage, onAttach]);

  // Only a failure that appears ends an acceptance: a tap may be retrying the one still shown
  useEffect(() => {
    const current = acceptedRef.current;
    if (!sendFailure || !current) return;
    setAccepted(null);
    if (sendFailure.kind === 'gone') toastDeletedChat(current.draft?.text ?? '');
    else toast.error(NOT_SENT);
  }, [sendFailure, setAccepted]);

  useEffect(() => {
    const current = acceptedRef.current;
    if (!current) return;
    if (!isSending) {
      setAccepted(null);
      return;
    }
    if (isArchived && !current.wasArchived) {
      setAccepted(null);
      toast.error('Message not sent. This chat was archived.');
      return;
    }
    if (sendHeld || isRecording || isEnhancing) return;
    setAccepted(null);
    if (!clearIfDelivered()) submitOrStop(false, isStreaming || isReplying);
  }, [
    isSending,
    isArchived,
    sendHeld,
    isRecording,
    isEnhancing,
    isStreaming,
    isReplying,
    clearIfDelivered,
    submitOrStop,
    setAccepted,
  ]);

  useEffect(
    () => () => {
      if (!acceptedRef.current || !chatId) return;
      acceptedRef.current = null;
      unsentMessagesStorage.remove(chatId);
      if (hasUnsentInput(chatId)) toast.error("Message not sent. It's still in that chat.");
    },
    [chatId],
  );

  const handleRemoveSelection = useCallback(
    (index: number) => {
      if (chatId) useUIStore.getState().removeComposerSelection(chatId, index);
    },
    [chatId],
  );

  const handleTokenDeleteKeyDown = useTokenDeleteKeyDown(messageRef, textareaRef);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<Element>) => {
      if (isImeComposing(event)) return;

      const handledByMentions = handleMentionKeyDown(event);
      if (handledByMentions) return;

      const handledBySlashCommands = handleSlashCommandKeyDown(event);
      if (handledBySlashCommands) return;

      if (handleTokenDeleteKeyDown(event)) return;

      if (isSubmitEnter(event)) {
        event.preventDefault();
        // Enter pressed before the video is uploaded means send, not stop.
        if (!videosReady && !hasContent) return;
        submitOrStop(false);
      }
    },
    [
      handleMentionKeyDown,
      handleSlashCommandKeyDown,
      handleTokenDeleteKeyDown,
      videosReady,
      hasContent,
      submitOrStop,
    ],
  );

  const handleSendClick = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      submitOrStop();
    },
    [submitOrStop],
  );

  return {
    isSending,
    handleSubmit,
    submitOrStop,
    handleRemoveSelection,
    handleKeyDown,
    handleSendClick,
  };
}
