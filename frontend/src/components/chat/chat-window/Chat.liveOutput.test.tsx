// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { clearAllStreamState } from '@/hooks/stream/streamRegistry';
import { useChatData } from '@/hooks/useChatData';
import { chatService } from '@/services/chatService';
import { useStreamStore } from '@/store/streamStore';
import { makeMessage } from '@/test/fixtures';
import type { AssistantStreamEvent, Chat as ChatRecord, Message } from '@/types/chat.types';
import { Chat } from './Chat';
import { ChatSessionOrchestrator } from './ChatSessionOrchestrator';

vi.mock('@/services/streamConnection', () => ({
  streamConnection: { configure: vi.fn(), requestReplay: vi.fn() },
}));
vi.mock('@/components/chat/message-input/Input', () => ({
  Input: ({ onStopStream }: { onStopStream: () => void }) => (
    <button onClick={onStopStream}>Stop</button>
  ),
}));
vi.mock('./MessageTrail', () => ({ MessageTrail: () => null }));
vi.mock('./FindInChat', () => ({ FindInChat: () => null }));
vi.mock('./ChatSelectionActions', () => ({ ChatSelectionActions: () => null }));

const turnEvents = (id: string, result?: string): AssistantStreamEvent[] => [
  {
    type: 'tool_completed',
    tool: {
      id,
      name: 'Bash',
      title: id,
      status: 'completed',
      input: { command: id },
      ...(result && { result }),
    },
  },
  { type: 'assistant_text', text: `reply ${id}` },
];

const user = (id: string) =>
  makeMessage(id, {
    role: 'user',
    stream_status: 'completed',
    content_text: id,
    content_render: { events: [{ type: 'user_text', text: id }] },
  });

const turn = (id: string, overrides: Partial<Message> = {}) =>
  makeMessage(id, {
    content_text: `reply ${id}`,
    content_render: { events: turnEvents(id) },
    tool_results_omitted: true,
    ...overrides,
  });

let queryClient: QueryClient;
let page: Message[];
let savedRender: AssistantStreamEvent[];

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
        <Chat />
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
}

const openChat = () =>
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <Pane />
      </MemoryRouter>
    </QueryClientProvider>,
  );

const setActiveTurn = (messageId: string | null) =>
  vi.spyOn(chatService, 'checkChatStatus').mockResolvedValue({
    has_active_task: messageId !== null,
    message_id: messageId ?? undefined,
  });

const awaitAttached = () =>
  waitFor(() => expect(useStreamStore.getState().getStreamByChat('c1')).toBeTruthy());

const rollups = () => screen.queryAllByRole('button', { name: /^Worked/ });

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('[]')),
  );
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(queryKeys.chat('c1'), { id: 'c1' } as ChatRecord);
  vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c1' } as ChatRecord);
  vi.spyOn(chatService, 'markChatViewed').mockResolvedValue();
  vi.spyOn(chatService, 'stopStream').mockResolvedValue();
  vi.spyOn(chatService, 'getMessages').mockImplementation(async () => ({
    items: [...page].reverse(),
    next_cursor: null,
    has_more: false,
  }));
  vi.spyOn(chatService, 'getMessageRender').mockImplementation(async () => ({
    events: savedRender,
  }));
  setActiveTurn(null);
});

afterEach(() => {
  clearAllStreamState();
  useStreamStore.setState(useStreamStore.getInitialState(), true);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Chat with a live turn that has no tool output', () => {
  it('keeps the running last turn flat before its stream attaches', async () => {
    page = [user('u1'), turn('a1')];
    openChat();

    expect(await screen.findByText('reply a1')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Load output' })).toBeTruthy();
    expect(rollups()).toHaveLength(0);
  });

  it('collapses an earlier in-progress turn and a stopped last turn', async () => {
    page = [user('u1'), turn('a1'), user('u2'), turn('a2', { stream_status: 'interrupted' })];
    openChat();

    expect(await screen.findByText('reply a2')).toBeTruthy();
    expect(rollups()).toHaveLength(2);
  });

  it('shows the full output after Stop once a page brings the finished turn', async () => {
    page = [user('u1'), turn('a1')];
    savedRender = turnEvents('a1', 'partial output');
    setActiveTurn('a1');
    const view = openChat();
    await awaitAttached();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(rollups()).toHaveLength(1));
    fireEvent.click(rollups()[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Load output' }));
    expect(await screen.findByText('partial output')).toBeTruthy();
    view.unmount();

    setActiveTurn(null);
    page = [user('u1'), turn('a1', { stream_status: 'interrupted' })];
    savedRender = turnEvents('a1', 'full output');
    openChat();
    await waitFor(() => expect(chatService.getMessages).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(rollups()).toHaveLength(1));
    fireEvent.click(rollups()[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Ran: a1' }));
    expect(screen.getByText('full output')).toBeTruthy();
    expect(screen.queryByText('partial output')).toBeNull();
  });

  it('caches no render of a handed-off turn until a page settles it', async () => {
    page = [user('u1'), turn('a1'), user('u2'), turn('a2')];
    savedRender = turnEvents('a1', 'partial output');
    setActiveTurn('a2');
    openChat();
    await awaitAttached();

    fireEvent.click(rollups()[0]);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Load output' }))[0]);
    expect(await screen.findByText('partial output')).toBeTruthy();
    expect(queryClient.getQueryData(queryKeys.messageRender('a1'))).toBeUndefined();

    page = [user('u1'), turn('a1', { stream_status: 'completed' }), user('u2'), turn('a2')];
    savedRender = turnEvents('a1', 'full output');
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.messages('c1') }));
    await waitFor(() =>
      expect(queryClient.getQueryData(queryKeys.messageRender('a1'))).toBeTruthy(),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Ran: a1' }));
    expect(await screen.findByText('full output')).toBeTruthy();
    expect(screen.queryByText('partial output')).toBeNull();
  });
});
