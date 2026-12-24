import { createContext, type RefObject } from 'react';
import type { MentionItem, SlashCommand } from '@/types/ui.types';
import type { ComposerSelection } from '@/store/uiStore';
import type { SendFailure } from '@/hooks/useChatData';
import type { VoiceRecorderControls } from '@/hooks/useVoiceRecorder';
import type { ContextUsageInfo } from '@/utils/contextUsage';
import type { DropdownPosition } from '@/components/ui/primitives/Dropdown/Dropdown';
import type { SendButtonStatus } from './SendButton';

export interface InputState {
  message: string;
  cursorPosition: number;
  isLoading: boolean;
  isDisabled: boolean;
  isSending: boolean;
  sendFailure: SendFailure | null;
  isStreaming: boolean;
  isEnhancing: boolean;
  hasMessage: boolean;
  hasContent: boolean;
  showFileUpload: boolean;
  showLoadingSpinner: boolean;
  isDragging: boolean;
  placeholders: readonly string[];
  selectedModelId: string;
  dropdownPosition: DropdownPosition;
  attachedFiles: File[] | null;
  attachedSelections: ComposerSelection[];
  recorder: VoiceRecorderControls;
  videosReady: boolean;
  previewUrls: string[];
  editingImage: File | null;
  contextUsage?: ContextUsageInfo;
  chatId?: string;
  machineId: string;
  isMentionActive: boolean;
  slashCommandSuggestions: SlashCommand[];
  highlightedSlashCommandIndex: number;
  filteredFiles: MentionItem[];
  filteredModels: MentionItem[];
  filteredChats: MentionItem[];
  highlightedMentionIndex: number;
}

export interface InputActions {
  setMessage: (value: string) => void;
  setCursorPosition: (pos: number) => void;
  setShowFileUpload: (v: boolean) => void;
  onModelChange: (modelId: string) => void;
  handleSubmit: (e: React.FormEvent) => void;
  submitOrStop: () => void;
  handleKeyDown: (e: React.KeyboardEvent<Element>) => void;
  handleSendClick: (e: React.MouseEvent) => void;
  handleEnhancePrompt: () => void;
  handleFileSelect: (files: File[]) => void;
  handleRemoveFile: (index: number) => void;
  handleRemoveSelection: (index: number) => void;
  handleDrawClick: (index: number) => void;
  handleDrawingSave: (dataUrl: string) => Promise<void>;
  handlePaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  closeDrawingModal: () => void;
  resetDragState: () => void;
  selectSlashCommand: (command: SlashCommand) => void;
  selectMention: (item: MentionItem) => void;
}

export interface InputMeta {
  formRef: RefObject<HTMLFormElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  dragHandlers: Record<string, (e: React.DragEvent<HTMLElement>) => void>;
}

export interface InputContextValue {
  state: InputState;
  actions: InputActions;
  meta: InputMeta;
}

export const InputContext = createContext<InputContextValue | null>(null);
export const InputStateContext = createContext<InputState | null>(null);
export const InputActionsContext = createContext<InputActions | null>(null);

export function composerSendStatus(state: InputState): SendButtonStatus {
  if (state.isSending) return 'sending';
  if (state.isStreaming) return state.hasContent ? 'ready' : 'streaming';
  if (state.isLoading) return 'loading';
  return state.hasContent ? 'ready' : 'idle';
}

export function isSendDisabled(state: InputState): boolean {
  const sendStatus = composerSendStatus(state);
  return (
    sendStatus === 'idle' ||
    state.isEnhancing ||
    state.isDisabled ||
    (sendStatus === 'ready' &&
      (state.recorder.state.status !== 'idle' ||
        !state.videosReady ||
        state.sendFailure?.kind === 'read' ||
        state.sendFailure?.kind === 'gone'))
  );
}
