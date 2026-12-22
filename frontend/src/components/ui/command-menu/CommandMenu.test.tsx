// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { sandboxService } from '@/services/sandboxService';
import { useUIStore } from '@/store/uiStore';
import type { FileMetadata } from '@/types/sandbox.types';
import { CommandMenu } from './CommandMenu';

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(1400);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useUIStore.setState({ commandMenuOpen: false });
});

it('requests the files when it opens and shows them as loading until they answer', async () => {
  let answer!: (files: FileMetadata[]) => void;
  const getFiles = vi
    .spyOn(sandboxService, 'getSandboxFilesMetadata')
    .mockReturnValue(new Promise((resolve) => (answer = resolve)));
  vi.spyOn(sandboxService, 'getGitBranches').mockReturnValue(new Promise(() => {}));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ChatProvider chatId="chat-1" sandboxId="sandbox">
          <CommandMenu />
        </ChatProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(getFiles).not.toHaveBeenCalled();

  await act(async () => useUIStore.setState({ commandMenuOpen: true, pendingMenuMode: 'files' }));
  expect(getFiles).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Loading files…')).toBeTruthy();

  await act(async () => answer([]));
  expect(await screen.findByText('No matching files')).toBeTruthy();
});
