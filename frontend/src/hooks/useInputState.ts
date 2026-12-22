import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { useDraftStore } from '@/store/draftStore';
import { useUIStore } from '@/store/uiStore';

interface UseInputStateParams {
  chatId: string;
}

interface UseInputStateResult {
  inputMessage: string;
  setInputMessage: Dispatch<SetStateAction<string>>;
  inputFiles: File[];
  setInputFiles: Dispatch<SetStateAction<File[]>>;
  clearInput: () => void;
}

export function hasUnsentInput(chatId: string): boolean {
  return (
    chatId in useDraftStore.getState().drafts ||
    !!useUIStore.getState().composerSelectionsByChat[chatId]?.length
  );
}

export function useInputState({ chatId }: UseInputStateParams): UseInputStateResult {
  const { text: inputMessage, files: inputFiles } = useDraftStore((state) =>
    state.getDraft(chatId),
  );

  const setInputMessage = useCallback(
    (value: SetStateAction<string>) =>
      useDraftStore.getState().updateDraft(chatId, (draft) => ({
        ...draft,
        text: typeof value === 'function' ? value(draft.text) : value,
      })),
    [chatId],
  );

  const setInputFiles = useCallback(
    (value: SetStateAction<File[]>) =>
      useDraftStore.getState().updateDraft(chatId, (draft) => ({
        ...draft,
        files: typeof value === 'function' ? value(draft.files) : value,
      })),
    [chatId],
  );

  const clearInput = useCallback(() => {
    setInputMessage('');
    setInputFiles([]);
  }, [setInputMessage, setInputFiles]);

  return {
    inputMessage,
    setInputMessage,
    inputFiles,
    setInputFiles,
    clearInput,
  };
}
