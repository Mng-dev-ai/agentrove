// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { useChatData } from '@/hooks/useChatData';
import { useChatInputMessageContext } from '@/hooks/useChatInputMessageContext';
import { useChatSessionActions, useChatSessionState } from '@/hooks/useChatSessionContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { chatService } from '@/services/chatService';
import { modelService } from '@/services/modelService';
import { streamService } from '@/services/streamService';
import { useChatStore } from '@/store/chatStore';
import { useDraftStore } from '@/store/draftStore';
import { forgetChat } from '@/store/forgetChat';
import { makeMessage } from '@/test/fixtures';
import type { Chat, Model } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { ChatSessionOrchestrator } from './ChatSessionOrchestrator';

vi.mock('@/services/streamConnection', () => ({
  streamConnection: { configure: vi.fn(), requestReplay: vi.fn() },
}));

let composerFiles: File[] | null = null;

function Composer() {
  const { inputMessage } = useChatInputMessageContext();
  const { attachedFiles, isStreaming, messages } = useChatSessionState();
  const { onSubmit } = useChatSessionActions();
  composerFiles = attachedFiles;
  return (
    <form onSubmit={onSubmit} aria-label="composer" aria-busy={isStreaming}>
      {messages.length} messages, draft: {inputMessage}
    </form>
  );
}

function Pane() {
  const { currentChat, fetchedMessages, hasFetchedMessages, threadRead, messagesQuery } =
    useChatData('c1');
  return (
    <ChatProvider chatId="c1">
      <ChatSessionOrchestrator
        chatId="c1"
        currentChat={currentChat}
        fetchedMessages={fetchedMessages}
        hasFetchedMessages={hasFetchedMessages}
        threadRead={threadRead}
        messagesQuery={messagesQuery}
      >
        <Composer />
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
}

async function openWithFirstSend() {
  vi.spyOn(chatService, 'getChat').mockResolvedValue({
    id: 'c1',
    last_model_id: 'sonnet',
  } as Chat);
  vi.spyOn(modelService, 'getModels').mockResolvedValue([
    { model_id: 'sonnet', agent_kind: 'claude', thinking_modes: [] } as unknown as Model,
  ]);
  const getMessages = vi.spyOn(chatService, 'getMessages').mockResolvedValue({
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

  const router = createMemoryRouter([{ path: '*', element: <Pane /> }], {
    initialEntries: [{ pathname: '/chat/c1', state: { initialPrompt: 'watch' } }],
  });
  const newQueryClient = () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), {
      instance_id: 'i1',
      capabilities: ['send_ids'],
    });
    return queryClient;
  };
  const openChat = () =>
    render(
      <QueryClientProvider client={newQueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  const { unmount } = openChat();
  await waitFor(() => expect(createCompletion).toHaveBeenCalledTimes(1));
  return { createCompletion, file, getMessages, openChat, rejectSend, unmount };
}

beforeEach(() => {
  vi.restoreAllMocks();
  useDraftStore.setState({ drafts: {}, resends: {}, returnTickets: new Set() });
});

it('puts a rejected first send back in the composer and does not repeat it on reopening', async () => {
  const { createCompletion, file, getMessages, openChat, rejectSend, unmount } =
    await openWithFirstSend();
  expect(screen.getByText('1 messages, draft:')).toBeTruthy();

  await act(async () => rejectSend(new Error('offline')));

  expect(screen.getByText('0 messages, draft: watch')).toBeTruthy();
  expect(composerFiles).toHaveLength(1);
  expect(composerFiles?.[0]).toBe(file);

  unmount();
  openChat();
  await waitFor(() => expect(getMessages).toHaveBeenCalledTimes(2));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(createCompletion).toHaveBeenCalledTimes(1);
});

it('does not put a rejected first send back in a chat deleted meanwhile', async () => {
  const { rejectSend, unmount } = await openWithFirstSend();
  unmount();
  forgetChat('c1');

  await act(async () => rejectSend(new Error('offline')));

  expect(useDraftStore.getState().drafts).toEqual({});
});

it('shows the turn a rejected first send had started when it is sent again', async () => {
  const { createCompletion, getMessages, rejectSend } = await openWithFirstSend();
  await act(async () => rejectSend(new Error('Failed to fetch')));
  const sentId = createCompletion.mock.calls[0][0].user_message_id!;
  getMessages.mockResolvedValue({
    items: [
      makeMessage('a1', { chat_id: 'c1', stream_status: 'in_progress' }),
      makeMessage(sentId, { chat_id: 'c1', role: 'user' }),
    ],
    next_cursor: null,
    has_more: false,
  });
  vi.mocked(chatService.checkChatStatus).mockResolvedValue({
    has_active_task: true,
    message_id: 'a1',
  });
  createCompletion.mockResolvedValue({
    messageId: 'a1',
    checkpointId: null,
    worktreeCwd: null,
    alreadyStarted: true,
  });
  const replayStream = vi.spyOn(streamService, 'replayStream').mockResolvedValue('s1');

  await act(async () => fireEvent.submit(screen.getByRole('form')));

  expect(createCompletion.mock.calls[1][0].user_message_id).toBe(sentId);
  await waitFor(() => expect(screen.getByText('2 messages, draft:')).toBeTruthy());
  expect(replayStream).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole('form').getAttribute('aria-busy')).toBe('true'));
  expect(replayStream).toHaveBeenCalledTimes(1);
  expect(screen.getByText('2 messages, draft:')).toBeTruthy();
});
