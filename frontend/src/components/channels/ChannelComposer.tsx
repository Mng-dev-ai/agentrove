import { useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import toast from 'react-hot-toast';
import { useRecentChatsQuery } from '@/hooks/queries/useChatQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { queryClient } from '@/lib/queryClient';
import { AttachButton } from '@/components/chat/message-input/AttachButton';
import { ComposerAttachmentSlots } from '@/components/chat/message-input/ComposerAttachmentSlots';
import { ComposerField } from '@/components/chat/message-input/ComposerField';
import { VoiceRecorder } from '@/components/chat/message-input/VoiceRecorder';
import { EnhanceButton } from '@/components/chat/message-input/EnhanceButton';
import { SendButton, type SendButtonStatus } from '@/components/chat/message-input/SendButton';
import { MentionSuggestionsPanel } from '@/components/chat/message-input/MentionSuggestionsPanel';
import { Textarea } from '@/components/chat/message-input/Textarea';
import { useChatContext } from '@/hooks/useChatContext';
import { useInsertToken, useTokenDeleteKeyDown } from '@/hooks/useComposerTokens';
import { useMentionSuggestions } from '@/hooks/useMentionSuggestions';
import { useInputAttachments } from '@/hooks/useInputAttachments';
import { useInputEnhance } from '@/hooks/useInputEnhance';
import { useDiscardVideosOnUnmount } from '@/hooks/useVideoUploads';
import { useVoiceRecorder } from '@/hooks/useVoiceRecorder';
import {
  usePostChannelMessageMutation,
  useStopChannelMutation,
} from '@/hooks/queries/useChannelQueries';
import { SelectionAttachments } from '@/components/chat/message-input/SelectionAttachments';
import { fetchAutoSteerQueuedMessages } from '@/hooks/queries/useSettingsQueries';
import { useChannelQueueStore } from '@/store/messageQueueStore';
import { channelMachineId } from '@/store/machineOrigin';
import { useAuthStore } from '@/store/authStore';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { buildComposerPrompt } from '@/utils/composerSelections';
import { isUploadedAudioFile, isUploadedVideoFile } from '@/utils/fileTypes';
import { isImeComposing, isSubmitEnter } from '@/utils/keyboard';
import type { Channel } from '@/types/channel.types';
import type { Chat, Model } from '@/types/chat.types';
import { channelMentionHandles } from './memberDraft';

const NO_SELECTIONS: ComposerSelection[] = [];
const NO_CHATS: Chat[] = [];
const NO_MODELS: Model[] = [];

interface ChannelComposerProps {
  channel: Channel;
  isBusy: boolean;
  onSend: () => void;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  disabled: boolean;
  placeholder?: string;
}

export function ChannelComposer({
  channel,
  isBusy,
  onSend,
  draft,
  setDraft,
  disabled,
  placeholder,
}: ChannelComposerProps) {
  const [files, setFiles] = useState<File[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [cursorPosition, setCursorPosition] = useState(0);
  const { fileStructure } = useChatContext();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const { data: recentChats } = useRecentChatsQuery(isAuthenticated);
  const machineId = channelMachineId(channel.id);
  const { data: models = NO_MODELS } = useModelsQuery({ enabled: isAuthenticated, machineId });
  const memberNames = useMemo(() => channelMentionHandles(channel.members), [channel.members]);
  const insertTokenAt = useInsertToken(draftRef, setDraft, setCursorPosition, textareaRef);
  const handleTokenDeleteKeyDown = useTokenDeleteKeyDown(draftRef, textareaRef);
  const mentions = useMentionSuggestions({
    message: draft,
    cursorPosition,
    fileStructure,
    chats: recentChats?.items ?? NO_CHATS,
    models,
    members: memberNames,
    onSelect: (item, startPos, endPos) => insertTokenAt(`@${item.path}`, startPos, endPos),
  });

  const postMessage = usePostChannelMessageMutation();
  const stopChannel = useStopChannelMutation();
  const hasDraft = draft.trim().length > 0;
  // Diff comments and editor selections target the anchor chat's composer key.
  const selections = useUIStore(
    (state) => state.composerSelectionsByChat[channel.anchor_chat_id] ?? NO_SELECTIONS,
  );

  const attachments = useInputAttachments({ machineId, attachedFiles: files, onAttach: setFiles });
  const canSend =
    hasDraft ||
    selections.length > 0 ||
    files.some(isUploadedAudioFile) ||
    (attachments.videosReady && files.some(isUploadedVideoFile));
  useDiscardVideosOnUnmount(files);
  const recorder = useVoiceRecorder((file) => setFiles((current) => [...current, file]));
  const isRecording = recorder.state.status !== 'idle';
  const { isEnhancing, handleEnhancePrompt } = useInputEnhance({
    setMessage: setDraft,
    textareaRef,
    selectedModelId: channel.members[0].model_id,
    messageRef: draftRef,
    hasMessage: hasDraft,
  });

  const handleSend = async () => {
    const text = draft.trim();
    if (disabled || !canSend || isRecording || !attachments.videosReady) return;
    if (postMessage.isPending || isEnhancing) return;
    const content = buildComposerPrompt(selections, text, files);
    const sentFiles = files;
    const sentSelections = selections;
    setDraft('');
    setFiles([]);
    useUIStore.getState().clearComposerSelections(channel.anchor_chat_id);
    onSend();
    try {
      if (isBusy) {
        const sendNow =
          !sentFiles.some(isUploadedVideoFile) &&
          (await fetchAutoSteerQueuedMessages(queryClient, machineId));
        const result = await useChannelQueueStore
          .getState()
          .queueMessage(channel.id, content, sentFiles, sendNow);
        // The send event can beat the enqueue response and miss the temp id.
        if (!sendNow || result.send_now_failed) {
          void useChannelQueueStore.getState().fetchQueue(channel.id);
        }
      } else {
        await postMessage.mutateAsync({ channelId: channel.id, content, files: sentFiles });
      }
    } catch (error) {
      setDraft((current) => (current ? `${text}\n${current}` : text));
      setFiles((current) => [...sentFiles, ...current]);
      sentSelections.forEach((selection) =>
        useUIStore.getState().addComposerSelection(channel.anchor_chat_id, selection),
      );
      toast.error(error instanceof Error ? error.message : 'Failed to send message');
    }
  };

  const placeholders = useMemo(
    () =>
      placeholder !== undefined
        ? [placeholder]
        : isBusy
          ? ['Type to queue message...', 'Queue…']
          : [`Message #${channel.name}`, 'Message…'],
    [placeholder, isBusy, channel.name],
  );

  const handleStop = () => {
    stopChannel.mutate(channel.id, {
      onError: (error) => toast.error(error.message || 'Failed to stop'),
    });
  };

  const sendStatus: SendButtonStatus = canSend
    ? 'ready'
    : isBusy
      ? 'streaming'
      : postMessage.isPending
        ? 'loading'
        : 'idle';

  return (
    <ComposerField
      onSubmit={(e) => {
        e.preventDefault();
        void handleSend();
      }}
      message={draft}
      placeholders={placeholders}
      isDragging={attachments.isDragging}
      dragHandlers={attachments.dragHandlers}
      attachments={
        <>
          <ComposerAttachmentSlots
            machineId={machineId}
            isDragging={attachments.isDragging}
            files={files}
            previewUrls={attachments.previewUrls}
            onRemoveFile={attachments.handleRemoveFile}
            onEditImage={attachments.handleDrawClick}
            showFileUpload={attachments.showFileUpload}
            onCloseFileUpload={() => attachments.setShowFileUpload(false)}
            onFileSelect={attachments.handleFileSelect}
            editingImageIndex={attachments.editingImageIndex}
            showDrawingModal={attachments.showDrawingModal}
            onCloseDrawing={attachments.closeDrawingModal}
            onSaveDrawing={attachments.handleDrawingSave}
          />
          <SelectionAttachments
            selections={selections}
            onRemove={(index) =>
              useUIStore.getState().removeComposerSelection(channel.anchor_chat_id, index)
            }
          />
        </>
      }
      leading={
        <>
          <AttachButton
            disabled={disabled}
            onAttach={() => {
              attachments.resetDragState();
              attachments.setShowFileUpload(true);
            }}
          />
          <VoiceRecorder recorder={recorder} machineId={machineId} disabled={disabled} />
        </>
      }
      textarea={(fittingPlaceholder) => (
        <>
          <Textarea
            ref={textareaRef}
            message={draft}
            setMessage={setDraft}
            placeholder={fittingPlaceholder}
            isLoading={postMessage.isPending}
            disabled={disabled}
            onPaste={attachments.handlePaste}
            onCursorPositionChange={setCursorPosition}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (mentions.handleKeyDown(e) || handleTokenDeleteKeyDown(e)) return;
              if (isSubmitEnter(e)) {
                e.preventDefault();
                void handleSend();
              }
            }}
          />
          {mentions.isActive && (
            <MentionSuggestionsPanel
              members={mentions.filteredMembers}
              files={mentions.filteredFiles}
              models={mentions.filteredModels}
              chats={mentions.filteredChats}
              highlightedIndex={mentions.highlightedIndex}
              onSelect={mentions.selectItem}
            />
          )}
        </>
      )}
      trailing={
        <>
          {hasDraft && (
            <EnhanceButton
              onEnhance={handleEnhancePrompt}
              isEnhancing={isEnhancing}
              disabled={disabled || postMessage.isPending}
            />
          )}
          <SendButton
            status={sendStatus}
            disabled={
              disabled ||
              sendStatus === 'idle' ||
              sendStatus === 'loading' ||
              isEnhancing ||
              ((isRecording || !attachments.videosReady) && sendStatus === 'ready') ||
              (sendStatus === 'streaming' && stopChannel.isPending)
            }
            onClick={canSend ? () => void handleSend() : handleStop}
          />
        </>
      }
    />
  );
}
