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
import { authStorage, chatStorage, savedChatsStorage } from '@/utils/storage';
import { Chat } from './Chat';
import { ChatSessionOrchestrator } from './ChatSessionOrchestrator';

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => true,
}));
vi.mock('@/components/chat/message-input/InputControls', () => ({
  ComposerFooter: () => null,
  ModelControls: () => null,
}));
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

const commits: { text: string | undefined; confirmed: boolean }[] = [];
function CommitLog() {
  const { messages, messagesConfirmed } = useChatSessionState();
  const event = messages[0]?.content_render?.events?.[0];
  commits.push({
    text: event?.type === 'assistant_text' ? event.text : undefined,
    confirmed: messagesConfirmed,
  });
  return null;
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
        <CommitLog />
        <Chat />
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
}

const openChat = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: productionClient.getDefaultOptions() })}
    >
      <MemoryRouter initialEntries={['/chat/c1']}>
        <PhoneTitle />
        <Pane />
      </MemoryRouter>
    </QueryClientProvider>,
  );

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const composer = () => screen.getByLabelText<HTMLTextAreaElement>('Message input');
const sendButton = () => screen.getByRole<HTMLButtonElement>('button', { name: /^send/i });
const isHeld = () => sendButton().disabled;

beforeEach(async () => {
  vi.useFakeTimers();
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
  ])('waits for both answers: $order', async ({ first, second, items }) => {
    const answer = holdReads({
      ...ANSWERS,
      [MESSAGES]: () => ({ items, next_cursor: null, has_more: false }),
    });
    openChat();
    await advance(200);
    expect(screen.getByText('copy text')).toBeTruthy();
    fireEvent.change(composer(), { target: { value: 'hello' } });

    const expectHeld = () => {
      expect(screen.getByText('Updating…')).toBeTruthy();
      expect(isHeld()).toBe(true);
      fireEvent.keyDown(composer(), { key: 'Enter' });
      expect(requests('/chat/chat')).toHaveLength(0);
      expect(composer().value).toBe('hello');
      expect(requests('/status')).toHaveLength(0);
      expect(chatStorage.getEventId('c1')).toBeNull();
    };
    expectHeld();
    await answer(first);
    expectHeld();
    await answer(second);

    expect(screen.queryByText('Updating…')).toBeNull();
    expect(screen.getByText('The title')).toBeTruthy();
    expect(isHeld()).toBe(false);
    expect(composer().value).toBe('hello');
    expect(requests('/status')).toHaveLength(1);
    expect(chatStorage.getEventId('c1')).toBe(String(items[0].last_seq));
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await advance(0);
    expect(requests('/chat/chat')).toHaveLength(1);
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
