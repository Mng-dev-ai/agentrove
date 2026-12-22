// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { useInputEnhance } from '@/hooks/useInputEnhance';
import { useInputState } from '@/hooks/useInputState';
import { authService } from '@/services/authService';
import { chatService } from '@/services/chatService';
import { useDraftStore } from '@/store/draftStore';

const queryClient = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

function useComposer() {
  const draft = useInputState({ chatId: 'chat-1' });
  const enhance = useInputEnhance({
    setMessage: draft.setInputMessage,
    textareaRef: { current: null },
    selectedModelId: 'model-1',
    messageRef: { current: draft.inputMessage },
    hasMessage: true,
  });
  return { ...draft, ...enhance };
}

async function startEnhancing() {
  let finishEnhancing!: (text: string) => void;
  const enhancePrompt = vi.spyOn(chatService, 'enhancePrompt').mockReturnValue(
    new Promise((resolve) => {
      finishEnhancing = resolve;
    }),
  );
  const { result, unmount } = renderHook(useComposer, { wrapper });
  act(() => result.current.setInputMessage('old'));
  await act(async () => result.current.handleEnhancePrompt());
  expect(enhancePrompt).toHaveBeenCalledWith('old', 'model-1');
  return { result, unmount, finishEnhancing };
}

beforeEach(() => {
  vi.restoreAllMocks();
  useDraftStore.setState({ drafts: {}, returnTickets: new Set() });
});

it('keeps text typed after a remount when the enhancement arrives late', async () => {
  const { unmount, finishEnhancing } = await startEnhancing();
  unmount();
  const { result } = renderHook(useComposer, { wrapper });
  act(() => result.current.setInputMessage('newer'));

  await act(async () => finishEnhancing('old, enhanced'));

  expect(result.current.inputMessage).toBe('newer');
});

it('does not bring a draft back when the enhancement arrives after logout', async () => {
  vi.spyOn(authService, 'logout').mockResolvedValue();
  const { unmount, finishEnhancing } = await startEnhancing();
  const { result: logout } = renderHook(() => useLogoutMutation(), { wrapper });
  await act(() => logout.current.mutateAsync());
  unmount();

  await act(async () => finishEnhancing('old, enhanced'));

  expect(useDraftStore.getState().drafts).toEqual({});
});
