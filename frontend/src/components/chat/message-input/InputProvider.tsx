import { useRef, useState, useMemo, type ReactNode } from 'react';
import { useAuthStore } from '@/store/authStore';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { useModelMap, useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useChatQuery, useRecentChatsQuery } from '@/hooks/queries/useChatQueries';
import { useFilesMetadataQuery } from '@/hooks/queries/useSandboxQueries';
import { useWorkspaceResourcesQuery } from '@/hooks/queries/useWorkspaceQueries';
import { useChatContext } from '@/hooks/useChatContext';
import { useInputAttachments } from '@/hooks/useInputAttachments';
import { useInputEnhance } from '@/hooks/useInputEnhance';
import { useInputSuggestions } from '@/hooks/useInputSuggestions';
import { useInputSubmit } from '@/hooks/useInputSubmit';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import {
  InputContext,
  InputStateContext,
  InputActionsContext,
  type InputState,
  type InputActions,
  type InputMeta,
  type InputContextValue,
} from './InputContext';
import type { InputProps } from './Input';
import {
  getAgentKindForModelId,
  supportsUsageUpdates,
  type Chat,
  type Model,
} from '@/types/chat.types';
import { isUploadedAudioFile, isUploadedVideoFile } from '@/utils/fileTypes';
import { parseTokenQuery } from '@/utils/mentionParser';
import { canAskSideQuestion, withSideQuestionCommand } from '@/utils/sideQuestion';

// Stable fallback so chat-less composers (New thread) don't churn the selector.
const NO_SELECTIONS: ComposerSelection[] = [];
const NO_CHATS: Chat[] = [];
const NO_MODELS: Model[] = [];
const ALWAYS_READY = () => true;

export function InputProvider({
  message,
  setMessage,
  onSubmit,
  onAttach,
  attachedFiles = null,
  isLoading,
  isStreaming = false,
  onStopStream,
  placeholder,
  selectedModelId,
  onModelChange,
  dropdownPosition = 'auto',
  contextUsage,
  chatId,
  machineId,
  showLoadingSpinner = false,
  disabled = false,
  sendHeld = false,
  sendFailure = null,
  prepareSend = ALWAYS_READY,
  isReplying = false,
  children,
}: InputProps & { children: ReactNode }) {
  const { fileStructure, builtinSlashCommands, personas } = useChatContext();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const chatMachineId = useChatMachineId(chatId);
  const modelMachineId = machineId ?? chatMachineId;
  const modelMap = useModelMap({ enabled: isAuthenticated, machineId: modelMachineId });
  const { data: models = NO_MODELS } = useModelsQuery({
    enabled: isAuthenticated,
    machineId: modelMachineId,
  });
  const selectedModel = modelMap.get(selectedModelId);
  const agentKind = selectedModel?.agent_kind ?? getAgentKindForModelId(selectedModelId);
  const { data: chat } = useChatQuery(chatId);
  const chatModel = modelMap.get(chat?.last_model_id ?? '');
  const sideQuestionAvailable = canAskSideQuestion(chat, chatModel);
  const slashCommands = useMemo(
    () =>
      sideQuestionAvailable
        ? {
            ...builtinSlashCommands,
            [agentKind]: withSideQuestionCommand(builtinSlashCommands[agentKind]),
          }
        : builtinSlashCommands,
    [sideQuestionAvailable, builtinSlashCommands, agentKind],
  );
  // Hide the context-usage indicator for agents whose ACP servers never emit
  // UsageUpdate notifications — without those events the value stays 0 and
  // the bar is misleading.
  const visibleContextUsage = supportsUsageUpdates(selectedModel, agentKind)
    ? contextUsage
    : undefined;
  const storedSelections = useUIStore((s) =>
    chatId ? s.composerSelectionsByChat[chatId] : undefined,
  );
  const attachedSelections = storedSelections ?? NO_SELECTIONS;

  const formRef = useRef<HTMLFormElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [cursorPosition, setCursorPosition] = useState(0);
  const launchSettled = useLaunchSettled();
  // On a phone the chat page doesn't fetch what these suggestions list; typing the token does
  const fetchesOnToken = useIsMobile() && !!chatId;
  const mentionNeedsData = fetchesOnToken && parseTokenQuery(message, cursorPosition, '@').isActive;
  const slashNeedsData = fetchesOnToken && parseTokenQuery(message, cursorPosition, '/').isActive;
  useFilesMetadataQuery(chat?.sandbox_id, chat?.worktree_cwd ?? undefined, {
    enabled: mentionNeedsData && !!chat,
  });
  useWorkspaceResourcesQuery(chatMachineId, chat?.workspace_id, slashNeedsData);
  const { data: recentChats } = useRecentChatsQuery(
    isAuthenticated && (fetchesOnToken ? mentionNeedsData : launchSettled),
  );
  const messageRef = useRef(message);
  messageRef.current = message;

  const hasMessage = message.trim().length > 0;

  const {
    previewUrls,
    showFileUpload,
    setShowFileUpload,
    editingImage,
    handleFileSelect,
    handleRemoveFile,
    handleDrawClick,
    handleDrawingSave,
    closeDrawingModal,
    isDragging,
    dragHandlers,
    resetDragState,
    handlePaste,
    videosReady,
  } = useInputAttachments({ machineId: modelMachineId, attachedFiles, onAttach });

  // A selection chip is prompt content on its own — it can be sent without text.
  const hasContent =
    hasMessage ||
    attachedSelections.length > 0 ||
    (attachedFiles?.some(isUploadedAudioFile) ?? false) ||
    (videosReady && (attachedFiles?.some(isUploadedVideoFile) ?? false));

  const recorder = useVoiceRecorder((file) => onAttach?.((current) => [...current, file]));

  const { isEnhancing, handleEnhancePrompt } = useInputEnhance({
    setMessage,
    textareaRef,
    selectedModelId,
    messageRef,
    hasMessage,
  });

  const {
    slashCommandSuggestions,
    highlightedSlashCommandIndex,
    selectSlashCommand,
    handleSlashCommandKeyDown,
    filteredFiles,
    filteredModels,
    filteredChats,
    highlightedMentionIndex,
    selectMention,
    handleMentionKeyDown,
    isMentionActive,
  } = useInputSuggestions({
    message,
    cursorPosition,
    setMessage,
    setCursorPosition,
    messageRef,
    textareaRef,
    fileStructure,
    mentionChats: recentChats?.items ?? NO_CHATS,
    mentionModels: models,
    chatId,
    builtinSlashCommands: slashCommands,
    agentKind,
  });

  const {
    isSending,
    handleSubmit,
    submitOrStop,
    handleRemoveSelection,
    handleKeyDown,
    handleSendClick,
  } = useInputSubmit({
    disabled,
    sendHeld,
    sendFailure,
    prepareSend,
    isReplying,
    hasContent,
    onSubmit,
    isEnhancing,
    isRecording: recorder.state.status !== 'idle',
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
  });

  const placeholders = useMemo(
    () =>
      isStreaming
        ? ['Type to queue message...', 'Queue…']
        : placeholder !== undefined
          ? [placeholder]
          : [
              'Message Agentrove... (@ to mention, / for commands)',
              'Message Agentrove…',
              'Message…',
            ],
    [isStreaming, placeholder],
  );

  const stateValue: InputState = useMemo(
    () => ({
      message,
      cursorPosition,
      isLoading,
      isDisabled: disabled,
      isSending,
      sendFailure,
      isStreaming,
      isEnhancing,
      hasMessage,
      hasContent,
      showFileUpload,
      showLoadingSpinner,
      isDragging,
      placeholders,
      selectedModelId,
      dropdownPosition,
      attachedFiles,
      attachedSelections,
      recorder,
      videosReady,
      previewUrls,
      editingImage,
      contextUsage: visibleContextUsage,
      chatId,
      machineId: modelMachineId,
      isMentionActive,
      slashCommandSuggestions,
      highlightedSlashCommandIndex,
      filteredFiles,
      filteredModels,
      filteredChats,
      highlightedMentionIndex,
    }),
    [
      message,
      cursorPosition,
      isLoading,
      disabled,
      isSending,
      sendFailure,
      isStreaming,
      isEnhancing,
      hasMessage,
      hasContent,
      showFileUpload,
      showLoadingSpinner,
      isDragging,
      placeholders,
      selectedModelId,
      dropdownPosition,
      attachedFiles,
      attachedSelections,
      recorder,
      videosReady,
      previewUrls,
      editingImage,
      visibleContextUsage,
      chatId,
      modelMachineId,
      isMentionActive,
      slashCommandSuggestions,
      highlightedSlashCommandIndex,
      filteredFiles,
      filteredModels,
      filteredChats,
      highlightedMentionIndex,
    ],
  );

  const actionsValue: InputActions = useMemo(
    () => ({
      setMessage,
      setCursorPosition,
      setShowFileUpload,
      onModelChange,
      handleSubmit,
      submitOrStop,
      handleKeyDown,
      handleSendClick,
      handleEnhancePrompt,
      handleFileSelect,
      handleRemoveFile,
      handleRemoveSelection,
      handleDrawClick,
      handleDrawingSave,
      handlePaste,
      closeDrawingModal,
      resetDragState,
      selectSlashCommand,
      selectMention,
    }),
    [
      setMessage,
      setCursorPosition,
      setShowFileUpload,
      onModelChange,
      handleSubmit,
      submitOrStop,
      handleKeyDown,
      handleSendClick,
      handleEnhancePrompt,
      handleFileSelect,
      handleRemoveFile,
      handleRemoveSelection,
      handleDrawClick,
      handleDrawingSave,
      handlePaste,
      closeDrawingModal,
      resetDragState,
      selectSlashCommand,
      selectMention,
    ],
  );

  const metaValue: InputMeta = useMemo(
    () => ({
      formRef,
      textareaRef,
      dragHandlers,
    }),
    [dragHandlers],
  );

  const value: InputContextValue = useMemo(
    () => ({ state: stateValue, actions: actionsValue, meta: metaValue }),
    [stateValue, actionsValue, metaValue],
  );

  return (
    <InputContext.Provider value={value}>
      <InputStateContext.Provider value={stateValue}>
        <InputActionsContext.Provider value={actionsValue}>{children}</InputActionsContext.Provider>
      </InputStateContext.Provider>
    </InputContext.Provider>
  );
}
