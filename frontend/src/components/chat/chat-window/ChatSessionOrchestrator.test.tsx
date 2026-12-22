// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { useChatData } from '@/hooks/useChatData';
import { useChatInputMessageContext } from '@/hooks/useChatInputMessageContext';
import { useChatSessionState } from '@/hooks/useChatSessionContext';
import { chatService } from '@/services/chatService';
import { modelService } from '@/services/modelService';
import { useChatStore } from '@/store/chatStore';
import type { Chat, Model } from '@/types/chat.types';
import { ChatSessionOrchestrator } from './ChatSessionOrchestrator';

vi.mock('@/services/streamConnection', () => ({
  streamConnection: { configure: vi.fn(), requestReplay: vi.fn() },
}));

let composerFiles: File[] | null = null;

function Composer() {
  const { inputMessage } = useChatInputMessageContext();
  const { attachedFiles, messages } = useChatSessionState();
  composerFiles = attachedFiles;
  return (
    <output>
      {messages.length} messages, draft: {inputMessage}
    </output>
  );
}

function Pane() {
  const { currentChat, fetchedMessages, hasFetchedMessages, messagesQuery } = useChatData('c1');
  return (
    <ChatProvider chatId="c1">
      <ChatSessionOrchestrator
        chatId="c1"
        currentChat={currentChat}
        fetchedMessages={fetchedMessages}
        hasFetchedMessages={hasFetchedMessages}
        messagesQuery={messagesQuery}
      >
        <Composer />
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
}

it('puts the prompt and files of a rejected first send back in the composer', async () => {
  vi.spyOn(chatService, 'getChat').mockResolvedValue({
    id: 'c1',
    last_model_id: 'sonnet',
  } as Chat);
  vi.spyOn(modelService, 'getModels').mockResolvedValue([
    { model_id: 'sonnet', agent_kind: 'claude', thinking_modes: [] } as unknown as Model,
  ]);
  vi.spyOn(chatService, 'getMessages').mockResolvedValue({
    items: [],
    next_cursor: null,
    has_more: false,
  });
  vi.spyOn(chatService, 'checkChatStatus').mockResolvedValue({ has_active_task: false });
  let rejectSend!: (error: Error) => void;
  const createCompletion = vi.spyOn(chatService, 'createCompletion').mockReturnValue(
    new Promise((_, reject) => {
      rejectSend = reject;
    }),
  );
  const file = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
  useChatStore.getState().setAttachedFilesForChat('c1', [file]);

  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[{ pathname: '/chat/c1', state: { initialPrompt: 'watch' } }]}>
        <Pane />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(createCompletion).toHaveBeenCalledTimes(1));
  expect(screen.getByText('1 messages, draft:')).toBeTruthy();

  await act(async () => rejectSend(new Error('offline')));

  expect(screen.getByText('0 messages, draft: watch')).toBeTruthy();
  expect(composerFiles).toHaveLength(1);
  expect(composerFiles?.[0]).toBe(file);
  expect(createCompletion).toHaveBeenCalledTimes(1);
});
