// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ThreadConnectionNotice } from '@/components/chat/chat-window/ThreadConnectionNotice';
import { useChatSessionState } from '@/hooks/useChatSessionContext';
import { queryClient as productionClient } from '@/lib/queryClient';
import { makeMessage } from '@/test/fixtures';
import { authStorage, savedChatsStorage } from '@/utils/storage';
import { ChatPage } from './ChatPage';

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => true,
}));
vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/components/layout/WorkspaceSurface/WorkspaceSurface', () => ({
  WorkspaceSurface: function Surface() {
    const { messages, threadRead } = useChatSessionState();
    return (
      <>
        <p>{messages.map((message) => message.content_text).join()}</p>
        <ThreadConnectionNotice threadRead={threadRead} hasMessages />
      </>
    );
  },
  WorkspaceTile: () => null,
}));

type Answer = () => Response | Promise<Response>;
const DETAIL = '/chats/c1';
const MESSAGES = '/chats/c1/messages';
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
    const path = [DETAIL, MESSAGES].find((candidate) => pathname.endsWith(candidate));
    return path ? answers[path]() : Response.json([]);
  });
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
  answers = { [DETAIL]: detail, [MESSAGES]: () => Response.json({}, { status: 500 }) };
  openChat();
  await advance(10_000);
  expect(screen.queryByText('copy')).toBeNull();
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
])('marks the chat viewed only after both answers, $order first', async ({ first, second }) => {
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
  release[first]();
  await advance(100);
  expect(count('/viewed')).toBe(0);
  release[second]();
  await advance(100);
  expect(count('/viewed')).toBe(1);
});
