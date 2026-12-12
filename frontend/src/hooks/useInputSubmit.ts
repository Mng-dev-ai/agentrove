import { useCallback, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { useChatSettings } from '@/hooks/useChatSettings';
import toast from 'react-hot-toast';
import { queryClient } from '@/lib/queryClient';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useStreamStore } from '@/store/streamStore';
import { fetchAutoSteerQueuedMessages } from '@/hooks/queries/useSettingsQueries';
import { chatMachineId } from '@/store/machineOrigin';
import { useMessageQueueStore } from '@/store/messageQueueStore';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { formatComposerSelections } from '@/utils/composerSelections';
import { coercePermissionModeForAgent } from '@/components/chat/permission-mode-selector/permissionModes';
import { coerceThinkingModeForAgent } from '@/components/chat/thinking-mode-selector/thinkingModes';
import {
  useChatSettingsStore,
  DEFAULT_WORKTREE,
  DEFAULT_FAST_MODE,
} from '@/store/chatSettingsStore';
import { resolvePersona } from '@/utils/settings';
import { isTouchOnlyDevice } from '@/utils/platform';
import { useTokenDeleteKeyDown } from '@/hooks/useComposerTokens';
import {
  sideQuestionErrorMessage,
  sideQuestionIntent,
  startSideQuestion,
} from '@/utils/sideQuestion';
import type { Persona } from '@/types/user.types';
import type { AgentKind, Chat, Model } from '@/types/chat.types';

interface UseInputSubmitOptions {
  disabled: boolean;
  hasContent: boolean;
  onSubmit: (e: React.FormEvent) => void;
  setPreviewDismissed: React.Dispatch<React.SetStateAction<boolean>>;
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
  hasContent,
  onSubmit,
  setPreviewDismissed,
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
  const { permissionMode, thinkingMode, persona } = useChatSettings(chatId);
  const sideQuestionPendingRef = useRef(false);
  const handleSubmit = useCallback(
    (event: React.FormEvent) => {
      event.preventDefault();
      if (disabled) return;
      if (!hasContent) return;

      setPreviewDismissed(true);
      onSubmit(event);
    },
    [disabled, hasContent, onSubmit, setPreviewDismissed],
  );

  const submitOrStop = useCallback(() => {
    if (isStreaming && !hasContent) {
      onStopStream?.();
      return;
    }

    if (disabled) return;

    const sideQuestion = sideQuestionIntent(messageRef.current, chat, chatModel);
    if (sideQuestion) {
      if (sideQuestion.kind === 'refuse') toast.error(sideQuestion.message);
      if (sideQuestion.kind !== 'ask' || sideQuestionPendingRef.current) return;
      const text = messageRef.current;
      const parentChatId = sideQuestion.chat.id;
      const sideAgentKind = sideQuestion.model.agent_kind;
      const sentFiles = attachedFiles ?? [];
      const sentSelections = attachedSelections;
      sideQuestionPendingRef.current = true;
      void startSideQuestion(
        sideQuestion,
        {
          prompt: formatComposerSelections(sentSelections, sideQuestion.question),
          attachedFiles,
        },
        {
          permissionMode: coercePermissionModeForAgent(permissionMode, sideAgentKind),
          thinkingMode: coerceThinkingModeForAgent(thinkingMode, sideAgentKind, sideQuestion.model),
          personaName: resolvePersona(persona, personas),
        },
      )
        .then(() => {
          if (messageRef.current === text) setMessage('');
          if (sentFiles.length > 0) {
            onAttach?.((current) => current.filter((file) => !sentFiles.includes(file)));
          }
          const uiStore = useUIStore.getState();
          const current = uiStore.composerSelectionsByChat[parentChatId] ?? [];
          for (let index = current.length - 1; index >= 0; index -= 1) {
            if (sentSelections.includes(current[index])) {
              uiStore.removeComposerSelection(parentChatId, index);
            }
          }
        })
        .catch((error: unknown) => toast.error(sideQuestionErrorMessage(error)))
        .finally(() => {
          sideQuestionPendingRef.current = false;
        });
      return;
    }

    if (isStreaming && hasContent && chatId) {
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
      const fullMessage = formatComposerSelections(attachedSelections, text.trim());
      const sentFiles = attachedFiles ?? [];
      void fetchAutoSteerQueuedMessages(queryClient, chatMachineId(chatId))
        .then(async (sendNow) => {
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
          if (result.send_now_failed) {
            void useMessageQueueStore.getState().fetchQueue(chatId);
          }
          if (sendNow && !useStreamStore.getState().getStreamByChat(chatId)) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.messages(chatId) });
          }
        })
        .catch((error: unknown) => {
          setMessage(messageRef.current ? `${text}\n${messageRef.current}` : text);
          onAttach?.((current) => [...sentFiles, ...current]);
          attachedSelections.forEach((selection) =>
            useUIStore.getState().addComposerSelection(chatId, selection),
          );
          toast.error(error instanceof Error ? error.message : 'Failed to send message');
        });
      setMessage('');
      onAttach?.([]);
      if (attachedSelections.length > 0) useUIStore.getState().clearComposerSelections(chatId);
      setPreviewDismissed(true);
      return;
    }

    if (isLoading) {
      onStopStream?.();
      return;
    }

    if (!hasContent) return;

    setPreviewDismissed(true);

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
  }, [
    disabled,
    hasContent,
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
    setPreviewDismissed,
  ]);

  const handleRemoveSelection = useCallback(
    (index: number) => {
      if (chatId) useUIStore.getState().removeComposerSelection(chatId, index);
    },
    [chatId],
  );

  const handleTokenDeleteKeyDown = useTokenDeleteKeyDown(messageRef, textareaRef);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<Element>) => {
      // WebKit can send the candidate-confirming Enter after compositionend, as keyCode 229
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;

      const handledByMentions = handleMentionKeyDown(event);
      if (handledByMentions) return;

      const handledBySlashCommands = handleSlashCommandKeyDown(event);
      if (handledBySlashCommands) return;

      if (handleTokenDeleteKeyDown(event)) return;

      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        (event.metaKey || event.ctrlKey || !isTouchOnlyDevice())
      ) {
        event.preventDefault();
        submitOrStop();
      }
    },
    [handleMentionKeyDown, handleSlashCommandKeyDown, handleTokenDeleteKeyDown, submitOrStop],
  );

  const handleSendClick = useCallback(
    (event: React.MouseEvent) => {
      event.preventDefault();
      submitOrStop();
    },
    [submitOrStop],
  );

  return {
    handleSubmit,
    submitOrStop,
    handleRemoveSelection,
    handleKeyDown,
    handleSendClick,
  };
}
