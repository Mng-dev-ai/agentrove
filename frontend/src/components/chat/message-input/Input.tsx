import { memo, type Dispatch, type SetStateAction } from 'react';
import { SendButton } from './SendButton';
import { AttachButton } from './AttachButton';
import { VoiceRecorder } from './VoiceRecorder';
import { EnhanceButton } from './EnhanceButton';
import { Textarea } from './Textarea';
import { ComposerFooter, ModelControls } from './InputControls';
import { ComposerField } from './ComposerField';
import { ComposerAttachmentSlots } from './ComposerAttachmentSlots';
import { SelectionAttachments } from './SelectionAttachments';
import { InputSuggestionsPanel } from './InputSuggestionsPanel';
import { InputProvider } from './InputProvider';
import { composerSendStatus, isSendDisabled } from './InputContext';
import { useInputContext } from '@/hooks/useInputContext';
import type { SendFailure } from '@/hooks/useChatData';
import type { ContextUsageInfo } from '@/utils/contextUsage';
import type { DropdownPosition } from '@/components/ui/primitives/Dropdown/Dropdown';

export interface InputProps {
  message: string;
  setMessage: (value: string) => void;
  onSubmit: (e: React.FormEvent) => void;
  onAttach?: Dispatch<SetStateAction<File[]>>;
  attachedFiles?: File[] | null;
  isLoading: boolean;
  isStreaming?: boolean;
  onStopStream?: () => void;
  placeholder?: string;
  selectedModelId: string;
  onModelChange: (modelId: string) => void;
  dropdownPosition?: DropdownPosition;
  contextUsage?: ContextUsageInfo;
  chatId?: string;
  machineId?: string;
  showLoadingSpinner?: boolean;
  disabled?: boolean;
  // A send is accepted, and goes out once this ends
  sendHeld?: boolean;
  sendFailure?: SendFailure | null;
  prepareSend?: () => boolean;
  // The newest reply runs, though its stream may not be attached yet
  isReplying?: boolean;
}

export const Input = memo(function Input(props: InputProps) {
  return (
    <InputProvider {...props}>
      <InputLayout />
    </InputProvider>
  );
});

function InputLayout() {
  const { state, actions, meta } = useInputContext();

  return (
    <ComposerField
      ref={meta.formRef}
      onSubmit={actions.handleSubmit}
      message={state.message}
      placeholders={state.placeholders}
      isDragging={state.isDragging}
      dragHandlers={meta.dragHandlers}
      attachments={
        <>
          <ComposerAttachmentSlots
            machineId={state.machineId}
            isDragging={state.isDragging}
            files={state.attachedFiles ?? []}
            previewUrls={state.previewUrls}
            onRemoveFile={actions.handleRemoveFile}
            onEditImage={actions.handleDrawClick}
            showFileUpload={state.showFileUpload}
            onCloseFileUpload={() => actions.setShowFileUpload(false)}
            onFileSelect={actions.handleFileSelect}
            editingImage={state.editingImage}
            onCloseDrawing={actions.closeDrawingModal}
            onSaveDrawing={actions.handleDrawingSave}
          />

          <SelectionAttachments
            selections={state.attachedSelections}
            onRemove={actions.handleRemoveSelection}
          />
        </>
      }
      leading={
        <>
          <AttachButton
            disabled={state.isDisabled}
            onAttach={() => {
              actions.resetDragState();
              actions.setShowFileUpload(true);
            }}
          />
          <VoiceRecorder
            recorder={state.recorder}
            machineId={state.machineId}
            disabled={state.isDisabled}
          />
        </>
      }
      textarea={(placeholder) => (
        <>
          <Textarea
            ref={meta.textareaRef}
            message={state.message}
            setMessage={actions.setMessage}
            placeholder={placeholder}
            isLoading={state.isLoading}
            disabled={state.isDisabled}
            onKeyDown={actions.handleKeyDown}
            onPaste={actions.handlePaste}
            onCursorPositionChange={actions.setCursorPosition}
          />
          <InputSuggestionsPanel />
        </>
      )}
      trailing={
        <>
          {state.hasMessage && (
            <EnhanceButton
              onEnhance={actions.handleEnhancePrompt}
              isEnhancing={state.isEnhancing}
              disabled={state.isLoading}
            />
          )}
          <ModelControls />
          <SendButton
            status={composerSendStatus(state)}
            disabled={isSendDisabled(state)}
            onClick={actions.handleSendClick}
            type="button"
            showLoadingSpinner={state.showLoadingSpinner}
          />
        </>
      }
    >
      <ComposerFooter />
    </ComposerField>
  );
}
