// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { chatService } from '@/services/chatService';
import { sandboxService } from '@/services/sandboxService';
import type { Chat } from '@/types/chat.types';
import { HEADER_TIMEOUT, NetworkError } from '@/types/errors.types';
import { EditorPane } from './EditorPane';

vi.mock('@/hooks/useFirstPaint', () => ({ useFirstPaint: () => true }));
vi.mock('../editor-view/View', () => ({ View: () => null }));
vi.mock('react-resizable-panels', () => ({
  PanelGroup: ({ children }: { children: ReactNode }) => children,
  Panel: ({ children }: { children: ReactNode }) => children,
  PanelResizeHandle: () => null,
}));

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('offers a retry instead of the empty state when the file listing times out', async () => {
  vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c1', sandbox_id: 's1' } as Chat);
  vi.spyOn(sandboxService, 'getGitChangedPaths').mockReturnValue(new Promise(() => {}));
  const list = vi
    .spyOn(sandboxService, 'getSandboxFilesMetadata')
    .mockRejectedValueOnce(new NetworkError('The server took too long to answer', HEADER_TIMEOUT))
    .mockResolvedValue([]);
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <EditorPane chatId="c1" />
    </QueryClientProvider>,
  );

  expect((await screen.findByRole('alert')).textContent).toContain("Couldn't load files");
  expect(screen.queryByText('No files yet')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No files yet')).toBeTruthy();
  expect(list).toHaveBeenCalledTimes(2);
});
