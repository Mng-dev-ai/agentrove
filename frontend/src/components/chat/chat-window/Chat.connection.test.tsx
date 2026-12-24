// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Layout } from '@/components/layout/Layout/Layout';
import { ChatProvider } from '@/contexts/ChatContext';
import { useCurrentUserQuery } from '@/hooks/queries/useAuthQueries';
import { useChatData } from '@/hooks/useChatData';
import { queryClient as productionClient } from '@/lib/queryClient';
import { assignChatsToMachine } from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { streamService } from '@/services/streamService';
import { makeMessage } from '@/test/fixtures';
import { authStorage } from '@/utils/storage';
import { Chat } from './Chat';
import { ChatSessionOrchestrator } from './ChatSessionOrchestrator';
import { ThreadConnectionNotice } from './ThreadConnectionNotice';

vi.mock('@/components/chat/message-input/Input', () => ({ Input: () => null }));
vi.mock('@/components/layout/TitleBar/TitleBar', () => ({ TitleBar: () => null }));
vi.mock('@/components/layout/NewThreadModal/NewThreadModal', () => ({
  NewThreadModal: () => null,
}));
vi.mock('./ChatSkeleton', () => ({ ChatSkeleton: () => <p>skeleton</p> }));
vi.mock('./MessageTrail', () => ({ MessageTrail: () => null }));
vi.mock('./FindInChat', () => ({ FindInChat: () => null }));
vi.mock('./ChatSelectionActions', () => ({ ChatSelectionActions: () => null }));

const fetchMock = vi.fn<typeof fetch>();
const requests = (path: string) =>
  fetchMock.mock.calls.filter(([url]) =>
    new URL(String(url), location.href).pathname.endsWith(path),
  );
const messageRequests = () => requests('/chats/c1/messages');

const hang = (_url: unknown, init?: RequestInit) =>
  new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('The operation was aborted', 'AbortError')),
    );
  });

const stallBody = () => new Response(new ReadableStream<Uint8Array>());

const serveText = (text: string) => async (url: unknown) => {
  const path = String(url);
  if (path.includes('/chats/c1/messages')) {
    const item = makeMessage('a1', {
      stream_status: 'completed',
      content_render: { events: [{ type: 'assistant_text', text }] },
    });
    return new Response(JSON.stringify({ items: [item], next_cursor: null, has_more: false }));
  }
  if (path.endsWith('/chats/c1')) return new Response(JSON.stringify({ id: 'c1' }));
  return new Response('[]');
};

const serve = serveText('server text');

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

function UserQuery() {
  useCurrentUserQuery();
  return null;
}

const openChat = (extra?: ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: productionClient.getDefaultOptions() })}
    >
      <MemoryRouter initialEntries={['/chat/c1']}>
        <Pane />
        {extra}
      </MemoryRouter>
    </QueryClientProvider>,
  );

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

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
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: { request: (_name: string, callback: () => unknown) => callback() },
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fetchMock.mockReset().mockImplementation(hang);
  localStorage.clear();
  await authStorage.setTokens('token', 'refresh');
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Chat without an answer from the server', () => {
  it('shows no notice while waiting, fails at 20 s, and retries', async () => {
    openChat();
    await advance(2_100);
    expect(screen.queryByRole('status')).toBeNull();
    await advance(17_800);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText("Couldn't load this chat")).toBeNull();

    await advance(200);
    expect(screen.getByText("Couldn't load this chat")).toBeTruthy();
    expect(messageRequests()).toHaveLength(1);

    fetchMock.mockImplementation(serve);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(100);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.queryByText("Couldn't load this chat")).toBeNull();
  });

  it.each([
    { origin: 'local', chatId: 'local-chat', shown: false },
    { origin: 'remote', chatId: 'remote-chat', shown: true },
  ])(
    'shows the notice of a $origin chat while the local server is unreachable: $shown',
    async ({ chatId, shown }) => {
      const store = useMachineStore.getState();
      store.addMachine({ id: 'vps', name: 'vps', url: 'https://vps.ts.net', pairing: null });
      assignChatsToMachine('vps', ['remote-chat']);
      render(
        <QueryClientProvider client={new QueryClient()}>
          <ChatProvider chatId={chatId}>
            <UserQuery />
            <ThreadConnectionNotice
              threadRead={{
                status: 'outdated',
                isRetrying: false,
                messagesUnconfirmed: false,
                sendHeld: false,
                sendFailure: null,
                prepareSend: () => true,
                isGone: false,
                retry: () => Promise.resolve(),
              }}
              hasMessages
            />
          </ChatProvider>
        </QueryClientProvider>,
      );
      await advance(20_100);
      expect(screen.queryByText("Couldn't refresh this chat") !== null).toBe(shown);
    },
  );

  it('keeps the skeleton while the detail is still read after the messages failed', async () => {
    fetchMock.mockImplementation(async (url, init) =>
      String(url).includes('/chats/c1/messages')
        ? new Response('{}', { status: 400 })
        : hang(url, init),
    );
    openChat();
    await advance(5_000);
    expect(screen.getByText('skeleton')).toBeTruthy();
    expect(screen.queryByText("Couldn't load this chat")).toBeNull();

    await advance(15_100);
    expect(screen.queryByText('skeleton')).toBeNull();
    expect(screen.getByText("Couldn't load this chat")).toBeTruthy();
  });

  it('fails at once while offline', async () => {
    onlineManager.setOnline(false);
    openChat();
    await advance(0);
    expect(screen.getByText("Couldn't load this chat")).toBeTruthy();
  });

  // Each request stays open; its answer names the request it belongs to
  const holdRequests = () => {
    const answers: (() => void)[] = [];
    let isHeld = true;
    fetchMock.mockImplementation((url) => {
      const text = isHeld ? 'late answer' : 'new answer';
      const answer = () => serveText(text)(url);
      return isHeld ? new Promise((resolve) => answers.push(() => resolve(answer()))) : answer();
    });
    return {
      release: () => (isHeld = false),
      answerLate: () => act(async () => answers.forEach((answer) => answer())),
    };
  };

  it('replaces hung requests on Retry and ignores their late answers', async () => {
    let retry!: () => Promise<unknown>;
    function Probe() {
      retry = useChatData('c1').threadRead.retry;
      return null;
    }
    const { release, answerLate } = holdRequests();
    openChat(<Probe />);
    await advance(5_000);
    const paths = ['/chats/c1', '/chats/c1/messages', '/models/'];
    expect(paths.map((path) => requests(path).length)).toEqual([1, 1, 1]);

    release();
    await act(async () => void retry());
    await advance(100);
    expect(paths.map((path) => requests(path).length)).toEqual([2, 2, 2]);
    expect(screen.getByText('new answer')).toBeTruthy();
    await answerLate();
    await advance(100);
    expect(screen.getByText('new answer')).toBeTruthy();
    expect(paths.map((path) => requests(path).length)).toEqual([2, 2, 2]);
  });

  it('replaces hung requests, models included, on the Retry of the banner', async () => {
    const { release, answerLate } = holdRequests();
    const heldFetch = fetchMock.getMockImplementation()!;
    let userFails = true;
    fetchMock.mockImplementation(async (url, init) => {
      if (!String(url).endsWith('/auth/me')) return heldFetch(url, init);
      return userFails ? new Response('{}', { status: 503 }) : Response.json({ id: 'a' });
    });
    openChat(
      <Layout>
        <UserQuery />
      </Layout>,
    );
    await advance(5_000);
    expect(screen.getByText("Can't connect to the server")).toBeTruthy();
    const paths = ['/chats/c1', '/chats/c1/messages', '/models/'];
    expect(paths.map((path) => requests(path).length)).toEqual([1, 1, 1]);

    userFails = false;
    release();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(100);
    expect(paths.map((path) => requests(path).length)).toEqual([2, 2, 2]);
    expect(screen.queryByText("Can't connect to the server")).toBeNull();
    await answerLate();
    await advance(100);
    expect(screen.getByText('new answer')).toBeTruthy();
    expect(paths.map((path) => requests(path).length)).toEqual([2, 2, 2]);
  });

  it('re-requests only what hangs on the Retry of the banner', async () => {
    let isServerBack = false;
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/auth/me')) {
        return isServerBack ? Response.json({ id: 'a' }) : new Response('{}', { status: 503 });
      }
      if (String(url).endsWith('/models/') && !isServerBack) return hang(url, init);
      return serve(url);
    });
    openChat(
      <Layout>
        <UserQuery />
      </Layout>,
    );
    await advance(5_000);
    const paths = ['/chats/c1', '/chats/c1/messages', '/models/'];
    expect(paths.map((path) => requests(path).length)).toEqual([1, 1, 1]);

    isServerBack = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(100);
    expect(screen.queryByText("Can't connect to the server")).toBeNull();
    expect(paths.map((path) => requests(path).length)).toEqual([1, 1, 2]);
  });

  it('shows no notice while ten loaded pages are read again', async () => {
    const lastPage = 10;
    fetchMock.mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(String(url), location.href);
      if (!pathname.endsWith('/chats/c1/messages')) return serve(url);
      await new Promise((resolve) => setTimeout(resolve, 250));
      const index = Number(searchParams.get('cursor') ?? 1);
      return Response.json({
        items: [makeMessage(`m${index}`, { stream_status: 'completed' })],
        next_cursor: index < lastPage ? String(index + 1) : null,
        has_more: index < lastPage,
      });
    });
    let messagesQuery!: ReturnType<typeof useChatData>['messagesQuery'];
    function Probe() {
      messagesQuery = useChatData('c1').messagesQuery;
      return null;
    }
    openChat(<Probe />);
    await advance(300);
    while (messagesQuery.hasNextPage) {
      act(() => void messagesQuery.fetchNextPage());
      await advance(300);
    }
    expect(messageRequests()).toHaveLength(lastPage);

    act(() => void messagesQuery.refetch());
    for (let elapsed = 0; elapsed < 3_000; elapsed += 100) {
      await advance(100);
      expect(screen.queryByRole('status')).toBeNull();
    }
    expect(messageRequests()).toHaveLength(2 * lastPage);
  });

  it('offers Retry when an older page failed, and keeps the notice of a failed refresh', async () => {
    const failing = { older: true, latest: false };
    fetchMock.mockImplementation(async (url) => {
      const { pathname, searchParams } = new URL(String(url), location.href);
      if (!pathname.endsWith('/chats/c1/messages')) return serve(url);
      const cursor = searchParams.get('cursor');
      if (cursor ? failing.older : failing.latest) return new Response('{}', { status: 400 });
      const page = Number(cursor ?? 1);
      return Response.json({
        items: [makeMessage(`m${page}`, { stream_status: 'completed' })],
        next_cursor: String(page + 1),
        has_more: true,
      });
    });
    let messagesQuery!: ReturnType<typeof useChatData>['messagesQuery'];
    function Probe() {
      messagesQuery = useChatData('c1').messagesQuery;
      return null;
    }
    openChat(<Probe />);
    await advance(300);
    act(() => void messagesQuery.fetchNextPage());
    await advance(5_000);
    expect(screen.getByText("Couldn't load older messages")).toBeTruthy();

    failing.older = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(300);
    expect(messagesQuery.data?.pages).toHaveLength(2);
    expect(screen.queryByRole('status')).toBeNull();

    failing.older = true;
    failing.latest = true;
    act(() => void messagesQuery.refetch());
    await advance(5_000);
    expect(screen.getByText("Couldn't refresh this chat")).toBeTruthy();
    act(() => void messagesQuery.fetchNextPage());
    await advance(5_000);
    expect(messagesQuery.isFetchNextPageError).toBe(true);
    expect(screen.getByText("Couldn't refresh this chat")).toBeTruthy();
  });

  it('offers Retry when only the models failed, and recovers', async () => {
    let modelsFail = true;
    fetchMock.mockImplementation(async (url) =>
      modelsFail && String(url).endsWith('/models/')
        ? new Response('{}', { status: 500 })
        : serve(url),
    );
    openChat();
    await advance(15_000);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.getByText("Couldn't load the models")).toBeTruthy();

    modelsFail = false;
    const others = ['/chats/c1', '/chats/c1/messages', '/chats/c1/status'];
    expect(others.map((path) => requests(path).length)).toEqual([1, 1, 1]);
    const failed = requests('/models/').length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(100);
    expect(requests('/models/')).toHaveLength(failed + 1);
    expect(screen.queryByText("Couldn't load the models")).toBeNull();
    await advance(5_000);
    expect(others.map((path) => requests(path).length)).toEqual([1, 1, 1]);
  });

  it('keeps the messages in view while the detail is slow, failed and retried', async () => {
    let isDetailHung = true;
    fetchMock.mockImplementation(async (url, init) =>
      isDetailHung && String(url).endsWith('/chats/c1') ? hang(url, init) : serve(url),
    );
    openChat();
    await advance(2_100);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    await advance(17_800);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();

    await advance(200);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(10_000);
    expect(requests('/chats/c1')).toHaveLength(2);
    expect(screen.getByText("Couldn't refresh this chat")).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' }).disabled).toBe(true);
    await advance(10_100);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry' }).disabled).toBe(false);

    isDetailHung = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(100);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('server text')).toBeTruthy();
  });

  it('fails a first read whose body stalls, and recovers on Retry', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).includes('/chats/c1/messages') ? stallBody() : serve(url),
    );
    openChat();
    await advance(19_900);
    expect(screen.queryByText("Couldn't load this chat")).toBeNull();
    await advance(200);
    expect(screen.getByText("Couldn't load this chat")).toBeTruthy();
    expect(messageRequests()).toHaveLength(1);

    fetchMock.mockImplementation(serve);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(100);
    expect(messageRequests()).toHaveLength(2);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.queryByText("Couldn't load this chat")).toBeNull();
  });

  it('keeps the messages in view when the body of the detail stalls, and recovers on Retry', async () => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith('/chats/c1') ? stallBody() : serve(url),
    );
    openChat();
    await advance(19_900);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    await advance(200);
    expect(screen.getByText("Couldn't refresh this chat")).toBeTruthy();
    expect(screen.getByText('server text')).toBeTruthy();
    expect(requests('/chats/c1')).toHaveLength(1);

    fetchMock.mockImplementation(serve);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(100);
    expect(requests('/chats/c1')).toHaveLength(2);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('server text')).toBeTruthy();
  });

  it.each([
    { slow: 'detail of an empty thread', path: '/chats/c1', skeleton: false },
    { slow: 'messages', path: '/chats/c1/messages', skeleton: true },
  ])('shows no notice while only the $slow is read', async ({ path, skeleton }) => {
    fetchMock.mockImplementation(async (url, init) => {
      const { pathname } = new URL(String(url), location.href);
      if (pathname.endsWith(path)) return hang(url, init);
      if (!pathname.endsWith('/chats/c1/messages')) return serve(url);
      return Response.json({ items: [], next_cursor: null, has_more: false });
    });
    openChat();
    await advance(2_200);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText('skeleton') !== null).toBe(skeleton);
  });

  it('keeps the failure of a first open in view during its retry', async () => {
    openChat();
    await advance(20_100);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(10_000);
    expect(messageRequests()).toHaveLength(2);
    expect(screen.getByText("Couldn't load this chat")).toBeTruthy();
    expect(screen.queryByText('skeleton')).toBeNull();
  });

  it('retries failed models together with a check that hangs', async () => {
    let isServerBack = false;
    fetchMock.mockImplementation(async (url, init) => {
      const path = String(url);
      if (path.endsWith('/models/') && !isServerBack) return new Response('{}', { status: 400 });
      if (!path.endsWith('/chats/c1/status')) return serve(url);
      return isServerBack ? Response.json({ has_active_task: false }) : hang(url, init);
    });
    openChat();
    await advance(5_000);
    const paths = ['/models/', '/chats/c1/status', '/chats/c1', '/chats/c1/messages'];
    const before = paths.map((path) => requests(path).length);
    expect(before.slice(1)).toEqual([1, 1, 1]);

    isServerBack = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(1_000);
    expect(paths.map((path, index) => requests(path).length - before[index])).toEqual([1, 1, 0, 0]);
  });

  it('offers Retry when only the check for a running turn got no answer, and attaches to the turn', async () => {
    const replayStream = vi.spyOn(streamService, 'replayStream').mockResolvedValue('s1');
    let isStatusHung = true;
    fetchMock.mockImplementation(async (url, init) => {
      if (!String(url).endsWith('/chats/c1/status')) return serve(url);
      return isStatusHung
        ? hang(url, init)
        : Response.json({ has_active_task: true, message_id: 'a1', stream_id: 's1' });
    });
    openChat();
    await advance(5_000);
    expect(screen.getByText('server text')).toBeTruthy();
    expect(screen.queryByText("Couldn't refresh this chat")).toBeNull();
    await advance(60_000);
    expect(screen.getByText("Couldn't refresh this chat")).toBeTruthy();
    expect(requests('/chats/c1/status')).toHaveLength(1);

    isStatusHung = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(1_000);
    expect(screen.queryByText("Couldn't refresh this chat")).toBeNull();
    expect(requests('/chats/c1/status')).toHaveLength(2);
    const others = ['/chats/c1', '/chats/c1/messages', '/models/'];
    expect(others.map((path) => requests(path).length)).toEqual([1, 1, 1]);
    expect(replayStream).toHaveBeenCalledTimes(1);
  });

  it('ends a failed token refresh in a retryable error that a later refresh clears', async () => {
    let refreshStatus = 429;
    fetchMock.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/auth/jwt/refresh')) {
        return refreshStatus === 200
          ? new Response(JSON.stringify({ access_token: 'token2', refresh_token: 'refresh2' }))
          : new Response('{"detail":"Rate limit exceeded"}', { status: refreshStatus });
      }
      const sent = (init?.headers as Record<string, string>).Authorization;
      return sent.endsWith('2') ? serve(url) : new Response('{}', { status: 401 });
    });
    openChat();
    await advance(5_000);
    expect(screen.getByText("Couldn't load this chat")).toBeTruthy();

    refreshStatus = 200;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advance(100);
    expect(screen.getByText('server text')).toBeTruthy();
  });
});
