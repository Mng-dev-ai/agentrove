// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { clearAllStreamState } from '@/hooks/stream/streamRegistry';
import { useChatData } from '@/hooks/useChatData';
import { queryClient as productionClient } from '@/lib/queryClient';
import { chatService } from '@/services/chatService';
import { streamConnection } from '@/services/streamConnection';
import { useStreamStore } from '@/store/streamStore';
import { makeMessage, readMessagePages } from '@/test/fixtures';
import type { AssistantStreamEvent, Chat as ChatRecord, Message } from '@/types/chat.types';
import type { PaginatedMessages } from '@/types/api.types';
import type { StreamEnvelope } from '@/types/stream.types';
import type { ToolEventPayload } from '@/types/tools.types';
import { authStorage } from '@/utils/storage';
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

// streamService registers its raw-data handler once, when the module loads.
const deliverRawEnvelope = vi.mocked(streamConnection.configure).mock.calls[0][0].onEnvelopeData;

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

const step = (id: string, over: Partial<ToolEventPayload> = {}): AssistantStreamEvent => ({
  type: 'tool_completed',
  tool: { id, name: 'Bash', title: id, status: 'completed', ...over },
});

const widget = step('ui', {
  name: 'mcp__agentrove__render_ui',
  input: { html: '<p>hi</p>', title: 'UI' },
});

const widgetThenText: AssistantStreamEvent[] = [
  step('t1'),
  widget,
  { type: 'assistant_text', text: 'closing text' },
];

const pageResponse = (): PaginatedMessages => ({
  items: [...page].reverse(),
  next_cursor: null,
  has_more: false,
});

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
let nextSeq = 1;
let savedRender: AssistantStreamEvent[];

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

const deliver = (
  kind: string,
  payload: object,
  ids: Pick<StreamEnvelope, 'messageId' | 'streamId'> = { messageId: 'a1', streamId: 's1' },
) => deliverRawEnvelope(JSON.stringify({ chatId: 'c1', ...ids, seq: nextSeq++, kind, payload }));

const deliverHandoff = (priorDurationMs: number | null) =>
  deliver('queue_processing', {
    queued_message_id: 'q1',
    user_message_id: 'u2',
    assistant_message_id: 'a2',
    checkpoint_id: null,
    content: 'u2',
    model_id: 'm',
    attachments: null,
    prior_duration_ms: priorDurationMs,
  });

function holdNextPage() {
  let release: (response: PaginatedMessages) => void = () => {};
  const held = new Promise<PaginatedMessages>((resolve) => (release = resolve));
  vi.mocked(chatService.getMessages).mockReturnValueOnce(held);
  return () => release(pageResponse());
}

const awaitCachedRender = (id: string) =>
  waitFor(() => expect(queryClient.getQueryData(queryKeys.messageRender(id))).toBeTruthy());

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
  void authStorage.setTokens('access', 'refresh');
  queryClient = new QueryClient({ defaultOptions: productionClient.getDefaultOptions() });
  queryClient.setQueryData(queryKeys.chat('c1'), { id: 'c1' } as ChatRecord);
  vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c1' } as ChatRecord);
  vi.spyOn(chatService, 'markChatViewed').mockResolvedValue();
  vi.spyOn(chatService, 'stopStream').mockResolvedValue();
  vi.spyOn(chatService, 'getMessages').mockImplementation(async () => pageResponse());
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
    expect(await screen.findByRole('button', { name: 'Ran: a1' })).toBeTruthy();
    expect(rollups()).toHaveLength(0);
  });

  it('shows an attachment that a running reply gets before any output', async () => {
    page = [
      user('u1'),
      makeMessage('a1', {
        attachments: [
          {
            id: 'att1',
            message_id: 'a1',
            file_url: '/api/v1/attachments/att1/preview',
            file_type: 'pdf',
            filename: 'report.pdf',
            created_at: '2024-01-01T00:00:00Z',
          },
        ],
      }),
    ];
    setActiveTurn('a1');
    openChat();
    await awaitAttached();

    expect(await screen.findByText('report.pdf')).toBeTruthy();
  });

  it('keeps open rows, the open sub-agent view and iframes when a refetch omits output', async () => {
    const events = (result?: string): AssistantStreamEvent[] => [
      step('t1', { input: { command: 't1' }, result }),
      step('g1', { name: 'Agent', input: { prompt: 'look around' }, result }),
      step('n1', { parent_id: 'g1', input: { command: 'n1' }, result }),
      { type: 'assistant_text', text: 'reply a1' },
      widget,
    ];
    const refetch = () =>
      act(() => queryClient.invalidateQueries({ queryKey: queryKeys.messages('c1') }));
    savedRender = events('saved output');
    page = [
      user('u1'),
      turn('a1', {
        content_render: { events: events('streamed output') },
        tool_results_omitted: false,
      }),
    ];
    openChat();
    const row = await screen.findByRole('button', { name: 'Ran: t1' });
    const iframe = await screen.findByTitle('UI');
    fireEvent.click(row);
    fireEvent.click(await screen.findByRole('button', { name: 'Expand agent view' }));
    const child = await screen.findByRole('button', { name: 'Ran: n1' });
    fireEvent.click(child);
    expect(screen.getAllByText('streamed output')).toHaveLength(3);
    expect(chatService.getMessageRender).not.toHaveBeenCalled();

    page = [user('u1'), turn('a1', { content_render: { events: events() } })];
    await refetch();
    await waitFor(() => expect(screen.getAllByText('saved output')).toHaveLength(3));
    expect(screen.queryByText('streamed output')).toBeNull();
    expect(screen.getByRole('button', { name: 'Ran: t1' })).toBe(row);
    expect(screen.getByRole('button', { name: 'Ran: n1' })).toBe(child);
    expect(screen.getByTitle('UI')).toBe(iframe);

    page = [
      user('u1'),
      turn('a1', { content_render: { events: events() }, stream_status: 'completed' }),
    ];
    await refetch();
    await waitFor(() => expect(rollups()).toHaveLength(1));
    expect(screen.getByTitle('UI')).toBe(iframe);
  });

  it.each<[string, Message['stream_status'], AssistantStreamEvent[], number]>([
    ['completed with text after it', 'completed', widgetThenText, 1],
    ['interrupted with text after it', 'interrupted', widgetThenText, 1],
    ['interrupted without any text', 'interrupted', [step('t1'), widget], 0],
  ])('keeps the iframe of a turn %s', async (_, endStatus, events, rollupCount) => {
    const settled = { content_render: { events }, tool_results_omitted: false };
    page = [user('u1'), turn('a1', settled)];
    openChat();
    const iframe = await screen.findByTitle('UI');
    expect(rollups()).toHaveLength(0);

    page = [user('u1'), turn('a1', { ...settled, stream_status: endStatus })];
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.messages('c1') }));
    await waitFor(() => expect(rollups()).toHaveLength(rollupCount));
    expect(readMessagePages(queryClient, 'c1')?.[0][0].stream_status).toBe(endStatus);
    expect(screen.getByTitle('UI')).toBe(iframe);
  });

  it('collapses an earlier in-progress turn and a stopped last turn', async () => {
    page = [user('u1'), turn('a1'), user('u2'), turn('a2', { stream_status: 'interrupted' })];
    openChat();

    expect(await screen.findByText('reply a2')).toBeTruthy();
    expect(rollups()).toHaveLength(2);
  });

  it('shows the final output after Stop when the cancelled event comes before the response', async () => {
    page = [user('u1'), turn('a1')];
    setActiveTurn('a1');
    openChat();
    await awaitAttached();
    vi.mocked(chatService.getMessages).mockReturnValue(new Promise(() => {}));
    vi.mocked(chatService.stopStream).mockImplementation(async () => {
      savedRender = turnEvents('a1', 'full output');
      deliver('cancelled', { duration_ms: 1000 });
    });

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(rollups()).toHaveLength(1));
    await waitFor(() => expect(chatService.getMessages).toHaveBeenCalledTimes(3));
    fireEvent.click(rollups()[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Ran: a1' }));
    expect(await screen.findByText('full output')).toBeTruthy();
  });

  it('settles from a refetched page when the Stop response comes first', async () => {
    page = [user('u1'), turn('a1')];
    savedRender = turnEvents('a1', 'partial output');
    setActiveTurn('a1');
    openChat();
    await awaitAttached();
    const releasePage = holdNextPage();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(rollups()).toHaveLength(1));
    act(() => deliver('cancelled', { duration_ms: 1000 }));
    fireEvent.click(rollups()[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Ran: a1' }));
    expect(await screen.findByText('partial output')).toBeTruthy();
    expect(queryClient.getQueryData(queryKeys.messageRender('a1'))).toBeUndefined();
    await waitFor(() => expect(chatService.getMessages).toHaveBeenCalledTimes(2));

    page = [user('u1'), turn('a1', { stream_status: 'interrupted' })];
    savedRender = turnEvents('a1', 'full output');
    await act(async () => releasePage());
    await awaitCachedRender('a1');
    fireEvent.click(screen.getByRole('button', { name: 'Ran: a1' }));
    expect(screen.getByText('full output')).toBeTruthy();
    expect(screen.queryByText('partial output')).toBeNull();
  });

  it('shows the messages when Stop comes before the first page', async () => {
    page = [user('u1'), turn('a1')];
    setActiveTurn('a1');
    const { unmount } = openChat();
    await awaitAttached();
    unmount();
    queryClient.removeQueries({ queryKey: queryKeys.messages('c1') });
    const releasePage = holdNextPage();
    openChat();

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(useStreamStore.getState().getStreamByChat('c1')).toBeUndefined());
    await act(async () => releasePage());
    expect(await screen.findByText('reply a1')).toBeTruthy();
    expect(rollups()).toHaveLength(1);
  });

  it.each([1000, null])(
    'settles the earlier turn at a queue handoff with a prior duration of %s, before any page',
    async (priorDurationMs) => {
      page = [user('u1'), turn('a1')];
      savedRender = turnEvents('a1', 'full output');
      setActiveTurn('a1');
      openChat();
      await awaitAttached();
      holdNextPage();

      act(() => deliverHandoff(priorDurationMs));
      await waitFor(() => expect(chatService.getMessages).toHaveBeenCalledTimes(2));
      fireEvent.click(rollups()[0]);
      fireEvent.click(await screen.findByRole('button', { name: 'Ran: a1' }));
      expect(await screen.findByText('full output')).toBeTruthy();
    },
  );

  it('shows a turn that Send now cut off as interrupted while the follow-up runs', async () => {
    const events: AssistantStreamEvent[] = [
      ...turnEvents('a1'),
      {
        type: 'tool_completed',
        tool: { id: 't2', name: 'Bash', title: 't2', status: 'completed' },
      },
    ];
    const cutOff = turn('a1', { content_render: { events } });
    page = [user('u1'), cutOff];
    setActiveTurn('a1');
    openChat();
    await awaitAttached();
    const releasePage = holdNextPage();

    act(() => deliverHandoff(1000));
    await waitFor(() => expect(chatService.getMessages).toHaveBeenCalledTimes(2));
    page = [user('u1'), { ...cutOff, stream_status: 'interrupted' }, user('u2'), makeMessage('a2')];
    await act(async () => releasePage());

    await waitFor(() => expect(screen.queryByText('reply a1')).toBeNull());
    expect(rollups()).toHaveLength(1);
    expect(useStreamStore.getState().getStreamByChat('c1')?.messageId).toBe('a2');
  });

  it('shows the last steps of a turn that ended while disconnected as the follow-up runs', async () => {
    page = [user('u1'), turn('a1')];
    setActiveTurn('a1');
    openChat();
    await awaitAttached();

    page = [
      user('u1'),
      turn('a1', {
        stream_status: 'completed',
        last_seq: 1000,
        content_render: {
          events: [...turnEvents('a1'), ...turnEvents('missed')],
        },
      }),
      user('u2'),
      makeMessage('a2'),
    ];
    act(() => deliverHandoff(1000));

    expect(await screen.findByText('reply missed')).toBeTruthy();
    expect(useStreamStore.getState().getStreamByChat('c1')?.messageId).toBe('a2');
  });

  it('keeps the missed last steps when the handoff is replayed after the refetch', async () => {
    page = [user('u1'), turn('a1')];
    setActiveTurn('a1');
    openChat();
    await awaitAttached();
    act(() => deliver('assistant_text', { text: ' streamed' }));
    expect(await screen.findByText('reply a1 streamed')).toBeTruthy();

    page = [
      user('u1'),
      turn('a1', {
        stream_status: 'completed',
        last_seq: 1000,
        duration_ms: 1000,
        content_render: { events: [...turnEvents('a1'), ...turnEvents('missed')] },
      }),
      user('u2'),
      makeMessage('a2'),
    ];
    await act(() => queryClient.invalidateQueries({ queryKey: queryKeys.messages('c1') }));
    expect(await screen.findByText('reply missed')).toBeTruthy();

    act(() => deliverHandoff(1000));
    await waitFor(() => expect(chatService.getMessages).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(queryClient.isFetching()).toBe(0));
    expect(screen.getByText('reply missed')).toBeTruthy();
    expect(useStreamStore.getState().getStreamByChat('c1')?.messageId).toBe('a2');
  });

  it('shows text replayed into a reply the page does not have yet', async () => {
    page = [user('u1')];
    vi.spyOn(chatService, 'checkChatStatus').mockResolvedValue({
      has_active_task: true,
      message_id: 'a1',
      last_seq: 1000,
    });
    openChat();
    await awaitAttached();

    act(() => deliver('assistant_text', { text: 'replayed text' }));
    expect(await screen.findByText('replayed text')).toBeTruthy();
  });

  it('keeps the earlier turn settled when a handoff and the follow-up stream off screen', async () => {
    page = [user('u1'), turn('a1')];
    savedRender = turnEvents('a1', 'full output');
    setActiveTurn('a1');
    const view = openChat();
    await awaitAttached();
    view.unmount();

    deliverHandoff(1000);
    deliver('assistant_text', { text: 'follow-up' }, { messageId: 'a2', streamId: 's2' });
    await waitFor(() =>
      expect(readMessagePages(queryClient, 'c1')?.[0][0]).toMatchObject({
        id: 'a2',
        content_text: 'follow-up',
      }),
    );

    holdNextPage();
    setActiveTurn('a2');
    openChat();
    expect(await screen.findByText('follow-up')).toBeTruthy();
    fireEvent.click(rollups()[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Ran: a1' }));
    expect(await screen.findByText('full output')).toBeTruthy();
    expect(chatService.getMessages).toHaveBeenCalledTimes(2);
  });
});
