// @vitest-environment jsdom
import { Fragment, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThreadConnectionNotice } from '@/components/chat/chat-window/ThreadConnectionNotice';
import { useChatSessionState } from '@/hooks/useChatSessionContext';
import { queryClient as productionClient } from '@/lib/queryClient';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import { makeMessage } from '@/test/fixtures';
import type { TileId } from '@/types/ui.types';
import { authStorage, savedChatsStorage } from '@/utils/storage';
import { ChatPage } from './ChatPage';

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => true,
}));
vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/components/chat/chat-window/Chat', () => ({
  Chat: function Messages() {
    const { messages, threadRead } = useChatSessionState();
    return (
      <>
        <p>{messages.map((message) => message.content_text).join()}</p>
        <ThreadConnectionNotice threadRead={threadRead} hasMessages />
      </>
    );
  },
}));
vi.mock('@/components/chat/session-panel/PaneSessionPanel', () => ({
  PaneSessionPanel: () => null,
}));
vi.mock('@/components/layout/WorkspaceSurface/WorkspaceSurface', () => ({
  WorkspaceSurface: ({ renderView }: { renderView: RenderView }) => (
    <>
      {renderView('agent:primary', true)}
      <Fragment key="split">{renderView('agent:split-1', false)}</Fragment>
    </>
  ),
  WorkspaceTile: ({ agent }: { agent: ReactNode }) => agent,
}));

type RenderView = (tileId: TileId, isVisible: boolean) => ReactNode;
type Answer = () => Response | Promise<Response>;
const DETAIL = '/chats/c1';
const MESSAGES = '/chats/c1/messages';
const SPLIT_DETAIL = '/chats/c2';
const SPLIT_MESSAGES = '/chats/c2/messages';
const pending: Answer = () => new Promise(() => {});
const message = (text: string) =>
  makeMessage('m1', { content_text: text, stream_status: 'completed' });
const detail: Answer = () => Response.json({ id: 'c1', title: 't' });
const serverPage: Answer = () =>
  Response.json({ items: [message('server')], next_cursor: null, has_more: false });

let answers: Record<string, Answer>;
let requested: string[];
const count = (path: string) => requested.filter((url) => url.endsWith(path)).length;
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const openChat = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: productionClient.getDefaultOptions() })}
    >
      <MemoryRouter initialEntries={['/chat/c1']}>
        <Routes>
          <Route path="/chat/:chatId" element={<ChatPage />} />
          <Route path="/" element={<p>home</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

beforeEach(async () => {
  vi.useFakeTimers();
  requested = [];
  vi.stubGlobal('innerWidth', 390);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), location.href);
    requested.push(pathname);
    const path = Object.keys(answers).find((candidate) => pathname.endsWith(candidate));
    return path ? answers[path]() : Response.json([]);
  });
  useUIStore.getState().resetWorkspace();
  useLaunchGateStore.setState({ settled: true });
  await authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: 'user-A' }))}.s`, 'refresh');
  savedChatsStorage.clear();
  savedChatsStorage.write([{ id: 'c1', savedAt: Date.now(), items: [message('copy')] }]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('leaves a chat whose copy the server refuses, and removes the copy', async () => {
  answers = { [DETAIL]: pending, [MESSAGES]: () => Response.json({}, { status: 403 }) };
  openChat();
  expect(screen.getByText('copy')).toBeTruthy();
  await advance(100);
  expect(screen.getByText('home')).toBeTruthy();
  expect(savedChatsStorage.read()).toEqual([]);
});

it('keeps the copy with the notice after a server error, and Retry replaces it', async () => {
  answers = { [DETAIL]: detail, [MESSAGES]: () => Response.json({}, { status: 500 }) };
  openChat();
  await advance(10_000);
  expect(screen.getByText('copy')).toBeTruthy();
  expect(screen.getByText("Couldn't refresh this chat")).toBeTruthy();

  answers[MESSAGES] = serverPage;
  const sent = count(MESSAGES);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await advance(100);
  expect(count(MESSAGES)).toBe(sent + 1);
  expect(screen.getByText('server')).toBeTruthy();
  expect(screen.queryByText("Couldn't refresh this chat")).toBeNull();
});

it('asks the server on Retry when the copy appeared after the failed read', async () => {
  vi.stubGlobal('innerWidth', 1024);
  savedChatsStorage.clear();
  answers = { [DETAIL]: detail, [MESSAGES]: () => Response.json({}, { status: 500 }) };
  openChat();
  await advance(10_000);
  expect(screen.queryByText('copy')).toBeNull();
  savedChatsStorage.write([{ id: 'c1', savedAt: Date.now(), items: [message('copy')] }]);
  vi.stubGlobal('innerWidth', 390);
  fireEvent(window, new Event('resize'));
  await advance(100);
  expect(screen.getByText('copy')).toBeTruthy();

  answers[MESSAGES] = serverPage;
  const sent = count(MESSAGES);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await advance(100);
  expect(count(MESSAGES)).toBe(sent + 1);
  expect(screen.getByText('server')).toBeTruthy();
});

it.each([
  { order: 'messages', first: MESSAGES, second: DETAIL },
  { order: 'detail', first: DETAIL, second: MESSAGES },
])(
  'marks the chat viewed once, when its messages answer, $order first',
  async ({ first, second }) => {
    const release: Record<string, () => void> = {};
    const hold =
      (path: string, answer: Answer): Answer =>
      () =>
        new Promise((resolve) => {
          release[path] = () => resolve(answer());
        });
    answers = { [DETAIL]: hold(DETAIL, detail), [MESSAGES]: hold(MESSAGES, serverPage) };
    openChat();
    await advance(100);
    expect(count('/viewed')).toBe(0);
    release[first]();
    await advance(100);
    expect(count('/viewed')).toBe(first === MESSAGES ? 1 : 0);
    release[second]();
    await advance(100);
    expect(count('/viewed')).toBe(1);
  },
);

describe('a split chat', () => {
  const VIEWED = '/chats/c2/viewed';
  const openSplit = async () => {
    openChat();
    await advance(100);
    act(() => useUIStore.getState().openChatInSplit('c2'));
    await advance(100);
  };

  beforeEach(() => {
    vi.stubGlobal('innerWidth', 1024);
    answers = {
      [DETAIL]: detail,
      [MESSAGES]: serverPage,
      [SPLIT_DETAIL]: pending,
      [SPLIT_MESSAGES]: pending,
    };
    savedChatsStorage.write([
      {
        id: 'c2',
        savedAt: Date.now(),
        items: [makeMessage('m2', { chat_id: 'c2', content_text: 'split copy' })],
      },
    ]);
  });

  it.each([{ paneOpens: 'at once' }, { paneOpens: 'after the launch' }])(
    'opened from a copy is marked viewed once its messages answer, its pane opening $paneOpens',
    async ({ paneOpens }) => {
      let release = () => {};
      answers[SPLIT_MESSAGES] = () =>
        new Promise((resolve) => {
          release = () =>
            resolve(
              Response.json({
                items: [makeMessage('m2', { chat_id: 'c2', content_text: 'split server' })],
                next_cursor: null,
                has_more: false,
              }),
            );
        });
      useLaunchGateStore.setState({ settled: paneOpens === 'at once' });
      await openSplit();
      act(() => useLaunchGateStore.setState({ settled: true }));
      await advance(100);
      expect(screen.getByText('split copy')).toBeTruthy();
      expect(count(VIEWED)).toBe(0);
      release();
      await advance(100);
      expect(screen.getByText('split server')).toBeTruthy();
      expect(count(VIEWED)).toBe(1);
    },
  );

  it('without a copy is marked viewed while its messages are pending', async () => {
    savedChatsStorage.clear();
    await openSplit();
    expect(count(SPLIT_MESSAGES)).toBe(1);
    expect(count(VIEWED)).toBe(1);
  });

  it('closes when its detail answers 404', async () => {
    answers[SPLIT_DETAIL] = () => Response.json({}, { status: 404 });
    await openSplit();
    await advance(5000);
    expect(useUIStore.getState().splitChatIds).toEqual([]);
    expect(count(VIEWED)).toBe(0);
  });

  it('is not marked viewed when its messages are refused and its detail is pending', async () => {
    answers[SPLIT_MESSAGES] = () => Response.json({}, { status: 403 });
    await openSplit();
    await advance(5000);
    expect(useUIStore.getState().splitChatIds).toEqual(['c2']);
    expect(count(VIEWED)).toBe(0);
  });
});
