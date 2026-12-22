import { useCallback, type RefObject } from 'react';
import { useEnhancePromptMutation } from '@/hooks/queries/useChatQueries';
import { canRestoreComposerFocus } from '@/utils/composerFocus';

interface UseInputEnhanceOptions {
  setMessage: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  selectedModelId: string;
  messageRef: RefObject<string>;
  hasMessage: boolean;
}

export function useInputEnhance({
  setMessage,
  textareaRef,
  selectedModelId,
  messageRef,
  hasMessage,
}: UseInputEnhanceOptions) {
  const focusTextarea = useCallback(
    (text: string) => {
      const textarea = textareaRef.current;
      if (textarea) {
        setTimeout(() => {
          if (!canRestoreComposerFocus(textarea)) return;
          textarea.focus();
          const length = text.length;
          textarea.setSelectionRange(length, length);
        }, 0);
      }
    },
    [textareaRef],
  );

  const { mutate: enhancePrompt, isPending: isEnhancing } = useEnhancePromptMutation();

  const handleEnhancePrompt = useCallback(() => {
    if (!hasMessage || isEnhancing) return;
    enhancePrompt(
      { prompt: messageRef.current.trim(), modelId: selectedModelId },
      {
        // Per call, so it is dropped once this composer unmounts: a hook-level callback still runs.
        onSuccess: (enhancedPrompt) => {
          setMessage(enhancedPrompt);
          focusTextarea(enhancedPrompt);
        },
      },
    );
  }, [
    hasMessage,
    isEnhancing,
    selectedModelId,
    enhancePrompt,
    messageRef,
    setMessage,
    focusTextarea,
  ]);

  return {
    isEnhancing,
    handleEnhancePrompt,
  };
}
