// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { authService } from '@/services/authService';
import { returnDraft, useDraftStore } from '@/store/draftStore';
import { useUIStore } from '@/store/uiStore';

it('clears every unsent text, file and selection chip on logout', async () => {
  vi.spyOn(authService, 'logout').mockResolvedValue();
  returnDraft('chat-1', {
    text: 'secret',
    files: [new File([], 'photo.png')],
    selections: [{ kind: 'chat', text: 'quoted' }],
  });
  const queryClient = new QueryClient();
  const { result } = renderHook(() => useLogoutMutation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });

  await result.current.mutateAsync();

  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useUIStore.getState().composerSelectionsByChat).toEqual({});
});
