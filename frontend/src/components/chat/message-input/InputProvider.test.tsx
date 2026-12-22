// @vitest-environment jsdom
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { chatService } from '@/services/chatService';
import { sandboxService } from '@/services/sandboxService';
import { workspaceService } from '@/services/workspaceService';
import { useAuthStore } from '@/store/authStore';
import type { Chat } from '@/types/chat.types';
import { Input } from './Input';

vi.mock('./InputControls', () => ({ ComposerFooter: () => null, ModelControls: () => null }));

const unanswered = () => new Promise<never>(() => {});
const CHAT = { id: 'chat-1', sandbox_id: 'sandbox', workspace_id: 'workspace' } as Chat;

function Composer() {
  const [message, setMessage] = useState('');
  return (
    <ChatProvider chatId={CHAT.id}>
      <Input
        message={message}
        setMessage={setMessage}
        onSubmit={vi.fn()}
        isLoading={false}
        selectedModelId="claude-x"
        onModelChange={vi.fn()}
        chatId={CHAT.id}
      />
    </ChatProvider>
  );
}

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  useAuthStore.setState({ isAuthenticated: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  useAuthStore.setState({ isAuthenticated: false });
});

it.each(
  [390, 1400].flatMap((width) => [
    { width, text: 'hello', files: 0, chats: 0, resources: 0 },
    { width, text: '@re', files: 1, chats: 1, resources: 0 },
    { width, text: '/re', files: 0, chats: 0, resources: 1 },
  ]),
)('at $width px, typing $text requests only what it lists', async (row) => {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(row.width);
  const getFiles = vi
    .spyOn(sandboxService, 'getSandboxFilesMetadata')
    .mockImplementation(unanswered);
  const listChats = vi.spyOn(chatService, 'listChats').mockImplementation(unanswered);
  const getResources = vi
    .spyOn(workspaceService, 'getWorkspaceResources')
    .mockImplementation(unanswered);
  vi.spyOn(workspaceService, 'listWorkspaces').mockImplementation(unanswered);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(queryKeys.chat(CHAT.id), CHAT);
  await act(async () => {
    render(
      <QueryClientProvider client={client}>
        <Composer />
      </QueryClientProvider>,
    );
  });

  fireEvent.change(screen.getByLabelText('Message input'), { target: { value: row.text } });

  expect(getFiles).toHaveBeenCalledTimes(row.files);
  expect(listChats).toHaveBeenCalledTimes(row.chats);
  expect(getResources).toHaveBeenCalledTimes(row.resources);
});
