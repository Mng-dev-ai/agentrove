import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useDiscardVideosOnUnmount } from '@/hooks/useVideoUploads';

interface UseInputStateParams {
  chatId: string | undefined;
}

interface UseInputStateResult {
  inputMessage: string;
  setInputMessage: Dispatch<SetStateAction<string>>;
  inputFiles: File[];
  setInputFiles: Dispatch<SetStateAction<File[]>>;
  clearInput: () => void;
}

const unsentMessages = new Map<string, string>();
const chatsWithUnsentFiles = new Set<string>();

function unsentMessage(chatId: string | undefined): string {
  return (chatId && unsentMessages.get(chatId)) || '';
}

export function hasUnsentInput(chatId: string): boolean {
  return unsentMessages.has(chatId) || chatsWithUnsentFiles.has(chatId);
}

export function useInputState({ chatId }: UseInputStateParams): UseInputStateResult {
  const [inputMessage, setInputMessageState] = useState(() => unsentMessage(chatId));
  const [inputFiles, setInputFiles] = useState<File[]>([]);
  useDiscardVideosOnUnmount(inputFiles);
  const inputMessageRef = useRef(inputMessage);
  const prevChatIdRef = useRef(chatId);

  if (prevChatIdRef.current !== chatId) {
    prevChatIdRef.current = chatId;
    inputMessageRef.current = unsentMessage(chatId);
    setInputMessageState(inputMessageRef.current);
    setInputFiles([]);
  }

  const setInputMessage = useCallback(
    (value: SetStateAction<string>) => {
      const next = typeof value === 'function' ? value(inputMessageRef.current) : value;
      inputMessageRef.current = next;
      if (chatId) {
        if (next) unsentMessages.set(chatId, next);
        else unsentMessages.delete(chatId);
      }
      setInputMessageState(next);
    },
    [chatId],
  );

  useEffect(() => {
    if (!chatId || inputFiles.length === 0) return;
    chatsWithUnsentFiles.add(chatId);
    return () => {
      chatsWithUnsentFiles.delete(chatId);
    };
  }, [chatId, inputFiles]);

  const clearInput = useCallback(() => {
    setInputMessage('');
    setInputFiles([]);
  }, [setInputMessage]);

  return {
    inputMessage,
    setInputMessage,
    inputFiles,
    setInputFiles,
    clearInput,
  };
}
