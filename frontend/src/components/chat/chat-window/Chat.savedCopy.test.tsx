// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PhoneTitle } from '@/components/layout/TitleBar/PhoneTitle';
import { ChatProvider } from '@/contexts/ChatContext';
import { useChatData } from '@/hooks/useChatData';
import { useChatSessionState } from '@/hooks/useChatSessionContext';
import { queryClient as productionClient } from '@/lib/queryClient';
import { useAuthStore } from '@/store/authStore';
import { turnStartsByChat, useStreamStore } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import { makeMessage } from '@/test/fixtures';
import type { Message } from '@/types/chat.types';
import type { ActiveStream } from '@/types/stream.types';
import { authStorage, chatStorage, savedChatsStorage } from '@/utils/storage';
import { Chat } from './Chat';
import { ChatSessionOrchestrator } from './ChatSessionOrchestrator';
import { useChatScroll } from './useChatScroll';

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => true,
}));
vi.mock('@/components/chat/message-input/InputControls', () => ({
  ComposerFooter: () => null,
  ModelControls: () => null,
}));
vi.mock('./useChatScroll', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useChatScroll')>();
  return { ...actual, useChatScroll: vi.fn(actual.useChatScroll) };
});
vi.mock('./MessageTrail', () => ({ MessageTrail: () => null }));
vi.mock('./FindInChat', () => ({ FindInChat: () => null }));
vi.mock('./ChatSelectionActions', () => ({ ChatSelectionActions: () => null }));

const reply = (text: string, seq: number): Message =>
  makeMessage('a1', {
    stream_status: 'completed',
    last_seq: seq,
    content_render: { events: [{ type: 'assistant_text', text }] },
  });
const COPY = reply('copy text', 5);
const DETAIL = '/chats/c1';
const MESSAGES = '/chats/c1/messages';
const ANSWERS: Record<string, () => object> = {
  [DETAIL]: () => ({ id: 'c1', title: 'The title', last_model_id: 'sonnet' }),
  [MESSAGES]: () => ({ items: [reply('server text', 9)], next_cursor: null, has_more: false }),
};

const fetchMock = vi.fn<typeof fetch>();
const requests = (path: string) =>
  fetchMock.mock.calls.filter(([url]) =>
    new URL(String(url), location.href).pathname.endsWith(path),
  );

// Both reads stay open until answered; everything else answers at once
function holdReads(answers = ANSWERS) {
  const release: Record<string, () => void> = {};
  fetchMock.mockImplementation((url) => {
    const { pathname } = new URL(String(url), location.href);
    const held = [DETAIL, MESSAGES].find((path) => pathname.endsWith(path));
    if (held) {
      return new Promise((resolve) => {
        release[held] = () => resolve(Response.json(answers[held]()));
      });
    }
    if (pathname.endsWith('/status')) {
      return Promise.resolve(Response.json({ has_active_task: false }));
    }
    if (pathname.endsWith('/models/')) {
      return Promise.resolve(
        Response.json([{ model_id: 'sonnet', agent_kind: 'claude', thinking_modes: [] }]),
      );
    }
    return Promise.resolve(Response.json([]));
  });
  return async (path: string) => {
    act(() => release[path]());
    await advance(200);
  };
}

const commits: { text: string | undefined; confirmed: boolean; hasNextPage: boolean }[] = [];
function CommitLog() {
  const { messages, messagesConfirmed, hasNextPage } = useChatSessionState();
  const event = messages[0]?.content_render?.events?.[0];
  commits.push({
    text: event?.type === 'assistant_text' ? event.text : undefined,
    confirmed: messagesConfirmed,
    hasNextPage,
  });
  return null;
}

function Pane({ chatId }: { chatId: string }) {
  const { currentChat, fetchedMessages, hasFetchedMessages, threadRead, messagesQuery } =
    useChatData(chatId);
  return (
    <ChatProvider chatId={chatId}>
      <ChatSessionOrchestrator
        key={chatId}
        chatId={chatId}
        currentChat={currentChat}
        fetchedMessages={fetchedMessages}
        hasFetchedMessages={hasFetchedMessages}
        threadRead={threadRead}
        messagesQuery={messagesQuery}
      >
        <CommitLog />
        <Chat />
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
}

function openChat() {
  const client = new QueryClient({ defaultOptions: productionClient.getDefaultOptions() });
  const page = (chatId: string) => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/chat/c1']}>
        <PhoneTitle />
        <Pane chatId={chatId} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const { rerender } = render(page('c1'));
  return { switchTo: (chatId: string) => rerender(page(chatId)) };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const composer = () => screen.getByLabelText<HTMLTextAreaElement>('Message input');
const sendButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^send/i });
const isHeld = () => sendButton().disabled;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('innerWidth', 390);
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
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  localStorage.clear();
  chatStorage.removeEventId('c1');
  turnStartsByChat.clear();
  useStreamStore.setState({ activeStreams: new Map(), activeStreamMetadata: [] });
  commits.length = 0;
  useAuthStore.setState({ isAuthenticated: true });
  useUIStore.setState({ visibleLayout: [['agent:primary']], focusedTile: null, splitChatIds: [] });
  await authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: 'user-A' }))}.s`, 'refresh');
  savedChatsStorage.clear();
  savedChatsStorage.write([{ id: 'c1', savedAt: Date.now(), items: [COPY] }]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a chat opened from its saved copy', () => {
  it.each([
    { order: 'messages first', first: MESSAGES, second: DETAIL, items: [reply('server text', 9)] },
    { order: 'detail first', first: DETAIL, second: MESSAGES, items: [reply('server text', 9)] },
    { order: 'a page identical to the copy', first: DETAIL, second: MESSAGES, items: [COPY] },
  ])(
    'reconnects after the messages and sends after both answers: $order',
    async ({ first, second, items }) => {
      const answer = holdReads({
        ...ANSWERS,
        [MESSAGES]: () => ({ items, next_cursor: null, has_more: false }),
      });
      openChat();
      await advance(200);
      expect(screen.getByText('copy text')).toBeTruthy();
      fireEvent.change(composer(), { target: { value: 'hello' } });

      const expectHeld = () => {
        expect(isHeld()).toBe(true);
        fireEvent.keyDown(composer(), { key: 'Enter' });
        expect(requests('/chat/chat')).toHaveLength(0);
        expect(composer().value).toBe('hello');
      };
      const expectAttached = (attached: boolean) => {
        expect(requests('/status')).toHaveLength(attached ? 1 : 0);
        expect(chatStorage.getEventId('c1')).toBe(attached ? String(items[0].last_seq) : null);
      };
      expectHeld();
      expectAttached(false);
      await answer(first);
      expectHeld();
      expectAttached(first === MESSAGES);
      await answer(second);

      expect(screen.getByText('The title')).toBeTruthy();
      expect(isHeld()).toBe(false);
      expect(composer().value).toBe('hello');
      expectAttached(true);
      fireEvent.keyDown(composer(), { key: 'Enter' });
      await advance(0);
      expect(requests('/chat/chat')).toHaveLength(1);
    },
  );

  it('has no title or menu until its detail answers', async () => {
    const answer = holdReads();
    openChat();
    await advance(200);
    expect(screen.getByText('copy text')).toBeTruthy();
    expect(screen.queryByText('Updating…')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Chat menu' })).toBeNull();
    await answer(DETAIL);
    expect(screen.getByText('The title')).toBeTruthy();
  });

  it('mounts nothing above the copy before the commit that replaces it', async () => {
    const answer = holdReads({
      [DETAIL]: () => ({ id: 'c1', title: 'The title', forked_from_chat_id: 'c0' }),
      [MESSAGES]: () => ({
        items: [reply('server text', 9)],
        next_cursor: 'older',
        has_more: true,
      }),
    });
    openChat();
    await advance(200);
    await answer(DETAIL);
    expect(screen.queryByText(/forked from/i)).toBeNull();
    await answer(MESSAGES);
    expect(commits.at(-1)).toEqual({ text: 'server text', confirmed: true, hasNextPage: true });
    expect(commits.filter(({ confirmed, hasNextPage }) => hasNextPage && !confirmed)).toEqual([]);
  });

  it('tells the scroll when the copy is replaced', async () => {
    const answer = holdReads();
    openChat();
    await advance(200);
    expect(vi.mocked(useChatScroll).mock.lastCall?.[0].confirmed).toBe(false);
    await answer(MESSAGES);
    expect(vi.mocked(useChatScroll).mock.lastCall?.[0].confirmed).toBe(true);
  });

  it('shows the server text of a reply whose stream is live', async () => {
    const running = (text: string, seq: number): Message => ({
      ...reply(text, seq),
      stream_status: 'in_progress',
    });
    savedChatsStorage.write([{ id: 'c1', savedAt: Date.now(), items: [running('copy text', 5)] }]);
    useStreamStore.getState().addStream({
      id: 's1',
      chatId: 'c1',
      messageId: 'a1',
      startTime: 0,
      isActive: true,
    } as ActiveStream);
    const answer = holdReads({
      ...ANSWERS,
      [MESSAGES]: () => ({
        items: [running('server text', 9)],
        next_cursor: null,
        has_more: false,
      }),
    });
    openChat();
    await advance(200);
    await answer(MESSAGES);
    expect(commits.at(-1)?.text).toBe('server text');
  });

  it('confirms the messages in the commit that shows them', async () => {
    const answer = holdReads();
    openChat();
    await advance(200);
    await answer(MESSAGES);
    const shown = commits.filter(({ text }) => text);
    expect(shown.find(({ text }) => text === 'copy text')?.confirmed).toBe(false);
    expect(shown.filter(({ text, confirmed }) => confirmed !== (text === 'server text'))).toEqual(
      [],
    );
  });
});

describe('a chat without a copy', () => {
  it('can send while its detail is pending after a chat opened from one', async () => {
    fetchMock.mockImplementation((url) =>
      String(url).includes('/chats/c2/messages')
        ? Promise.resolve(Response.json(ANSWERS[MESSAGES]()))
        : new Promise(() => {}),
    );
    const { switchTo } = openChat();
    await advance(200);
    fireEvent.change(composer(), { target: { value: 'hello' } });
    expect(isHeld()).toBe(true);
    switchTo('c2');
    await advance(200);
    fireEvent.change(composer(), { target: { value: 'hello' } });
    expect(isHeld()).toBe(false);
  });

  it('has no title or menu until its detail answers', async () => {
    savedChatsStorage.clear();
    const answer = holdReads();
    openChat();
    await answer(MESSAGES);
    expect(screen.queryByRole('button', { name: 'Chat menu' })).toBeNull();
    await answer(DETAIL);
    expect(screen.getByText('The title')).toBeTruthy();
  });

  it('can send while its detail is pending', async () => {
    savedChatsStorage.clear();
    const answer = holdReads();
    openChat();
    await answer(MESSAGES);
    fireEvent.change(composer(), { target: { value: 'hello' } });
    expect(isHeld()).toBe(false);
  });
});
