// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { authService } from '@/services/authService';
import { useChatStore } from '@/store/chatStore';
import { returnDraft, useDraftStore } from '@/store/draftStore';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { PENDING_NEW_CHAT_KEY } from '@/types/ui.types';
import { authStorage } from '@/utils/storage';
import { startVideoUpload, videoUploadState } from '@/utils/videoUpload';

function logOut(): Promise<void> {
  const queryClient = new QueryClient();
  const { result } = renderHook(() => useLogoutMutation(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
  return result.current.mutateAsync();
}

function uploadingVideo(): File {
  const video = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
  startVideoUpload(video, LOCAL_MACHINE_ID);
  return video;
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset().mockReturnValue(new Promise(() => {}));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('clears every unsent text, file and selection chip on logout', async () => {
  vi.spyOn(authService, 'logout').mockResolvedValue();
  returnDraft('chat-1', {
    text: 'secret',
    files: [new File([], 'photo.png')],
    selections: [{ kind: 'chat', text: 'quoted' }],
  });

  await logOut();

  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useUIStore.getState().composerSelectionsByChat).toEqual({});
});

it('clears drafts, tickets, chips and uploads when the logout request fails', async () => {
  await authStorage.setTokens('access', 'refresh');
  const video = uploadingVideo();
  returnDraft('chat-1', {
    text: 'secret',
    files: [video],
    selections: [{ kind: 'chat', text: 'quoted' }],
  });
  useDraftStore.getState().openReturn('chat-1');
  fetchMock.mockImplementation((url) =>
    String(url).endsWith('/auth/jwt/logout')
      ? Promise.reject(new TypeError('Failed to fetch'))
      : new Promise(() => {}),
  );

  await logOut().catch(() => undefined);

  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/auth/jwt/logout'))).toBe(true);
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(useDraftStore.getState().returnTickets.size).toBe(0);
  expect(useUIStore.getState().composerSelectionsByChat).toEqual({});
  expect(videoUploadState(video)).toBeUndefined();
});

it("stops the New thread draft's video upload on logout", async () => {
  vi.spyOn(authService, 'logout').mockResolvedValue();
  const video = uploadingVideo();
  useChatStore.getState().setAttachedFilesForChat(PENDING_NEW_CHAT_KEY, [video]);

  await logOut();

  expect(videoUploadState(video)).toBeUndefined();
  expect(useChatStore.getState().attachedFilesByChat[PENDING_NEW_CHAT_KEY]).toEqual([]);
});
