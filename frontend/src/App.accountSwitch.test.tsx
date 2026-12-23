// @vitest-environment jsdom
import { QueryClientProvider } from '@tanstack/react-query';
import { PersistQueryClientProvider } from '@tanstack/react-query-persist-client';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn() }));

const CACHE_KEY = 'agentrove-query-cache';
const PERSIST_THROTTLE_MS = 1000;

const jwt = (sub: string) =>
  `h.${btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 3600 }))}.s`;
const TOKENS: Record<string, string> = { A: jwt('user-A'), B: jwt('user-B') };

interface Feed {
  account: string;
  signal: AbortSignal;
  send: (event: object) => void;
}

let feeds: Feed[];
let loginAs: string;
let answering: boolean;
let replace: ReturnType<typeof vi.fn>;

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

function openFeed(account: string, signal: AbortSignal): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      feeds.push({
        account,
        signal,
        send: (event) =>
          controller.enqueue(
            new TextEncoder().encode(`event: chat_event\ndata: ${JSON.stringify(event)}\n\n`),
          ),
      });
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const { pathname } = new URL(String(input));
  if (pathname.endsWith('/auth/jwt/login')) {
    return json({ access_token: TOKENS[loginAs], refresh_token: `refresh-${loginAs}` });
  }
  const sent = new Headers(init?.headers).get('Authorization');
  const account = Object.keys(TOKENS).find((name) => sent === `Bearer ${TOKENS[name]}`);
  if (pathname.endsWith('/auth/jwt/logout')) return new Response(null, { status: 204 });
  if (pathname.endsWith('/chat/chats/events')) return openFeed(account!, init!.signal!);
  if (!answering) return new Promise(() => {});
  if (pathname.endsWith('/auth/me')) return json({ id: `user-${account}`, username: account });
  if (pathname.endsWith('/chat/chats')) {
    const chat = { id: `chat-${account}`, title: `${account}'s chat`, workspace_id: 'w' };
    return json({ items: [chat], page: 1, per_page: 25, total: 1, pages: 1 });
  }
  return new Promise(() => {});
}

// Each launch is a page load: fresh modules over the localStorage the tabs share.
async function launch() {
  cleanup();
  vi.resetModules();
  vi.doMock('@/components/layout/Layout/Layout', () => ({
    Layout: ({ children }: { children: React.ReactNode }) => children,
  }));
  vi.doMock('@/pages/HomePage/HomePage', async () => {
    const { useInfiniteChatsQuery } = await import('@/hooks/queries/useChatQueries');
    return {
      HomePage: () => {
        const { data } = useInfiniteChatsQuery();
        const chats = data?.pages.flatMap((page) => page.items) ?? [];
        return (
          <main>
            {chats.map((chat) => (
              <p key={chat.id}>{chat.title}</p>
            ))}
          </main>
        );
      },
    };
  });
  const { queryClient, persistOptions } = await import('@/lib/queryClient');
  const { default: App } = await import('./App');
  await act(async () => {
    render(
      <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
        <App />
      </PersistQueryClientProvider>,
    );
  });
  return { queryClient };
}

function writeFromOtherTab(key: string, value: string | null) {
  if (value === null) localStorage.removeItem(key);
  else localStorage.setItem(key, value);
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: value }));
}

async function signOutInOtherTab() {
  await act(async () => {
    localStorage.removeItem(CACHE_KEY);
    writeFromOtherTab('auth_token', null);
    writeFromOtherTab('refresh_token', null);
  });
}

async function signInInOtherTab(account: string) {
  await act(async () => {
    writeFromOtherTab('auth_token', TOKENS[account]);
    writeFromOtherTab('refresh_token', `refresh-${account}`);
  });
}

const passPersistThrottle = () =>
  act(() => new Promise((resolve) => setTimeout(resolve, PERSIST_THROTTLE_MS + 100)));

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  feeds = [];
  loginAs = 'A';
  answering = true;
  replace = vi.fn();
  vi.stubGlobal('fetch', vi.fn(serve));
  const { origin, protocol, host } = window.location;
  vi.stubGlobal('location', {
    origin,
    protocol,
    host,
    hash: '',
    search: '',
    get pathname() {
      return new URL(document.URL).pathname;
    },
    get href() {
      return document.URL;
    },
    replace,
  });
  localStorage.setItem('auth_token', TOKENS.A);
  localStorage.setItem('refresh_token', 'refresh-A');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('does not show a later launch the lists of an account signed out in another tab', async () => {
  const { queryClient } = await launch();
  await screen.findByText("A's chat");
  await passPersistThrottle();
  expect(localStorage.getItem(CACHE_KEY)).toContain("A's chat");

  await signOutInOtherTab();
  await signInInOtherTab('B');
  await act(async () => queryClient.setQueryData(['machine', 'local', 'workspaces'], []));
  await passPersistThrottle();

  answering = false;
  await launch();
  expect(screen.queryByText("A's chat")).toBeNull();
}, 20_000);

it('restores the lists on a reload by the same account and drops them for another', async () => {
  await launch();
  await screen.findByText("A's chat");
  await passPersistThrottle();

  answering = false;
  await launch();
  expect(screen.queryByText("A's chat")).not.toBeNull();

  localStorage.setItem('auth_token', TOKENS.B);
  await launch();
  expect(screen.queryByText("A's chat")).toBeNull();
  expect(localStorage.getItem(CACHE_KEY)).toBeNull();
}, 20_000);

it('stops persisting once another tab signs out or signs in as someone else', async () => {
  const { queryClient } = await launch();
  await screen.findByText("A's chat");
  await passPersistThrottle();
  const touchCache = () =>
    act(async () => queryClient.setQueryData(['machine', 'local', 'workspaces'], []));

  await signOutInOtherTab();
  await touchCache();
  await passPersistThrottle();
  expect(localStorage.getItem(CACHE_KEY)).toBeNull();

  await signInInOtherTab('B');
  localStorage.setItem(CACHE_KEY, "B's cache");
  await touchCache();
  await passPersistThrottle();
  expect(localStorage.getItem(CACHE_KEY)).toBe("B's cache");
}, 20_000);

it('keeps the page when another tab rotates the token of the same account', async () => {
  await launch();
  await screen.findByText("A's chat");

  await act(async () => writeFromOtherTab('auth_token', `${TOKENS.A}rotated`));

  expect(screen.queryByText("A's chat")).not.toBeNull();
  expect(replace).not.toHaveBeenCalled();
});

it('keeps the page when this tab signs out and then in as another account', async () => {
  const { queryClient } = await launch();
  await screen.findByText("A's chat");
  const { useLogout } = await import('@/hooks/useLogout');
  const { useLoginMutation } = await import('@/hooks/queries/useAuthQueries');
  const { result } = renderHook(() => ({ logout: useLogout(), login: useLoginMutation() }), {
    wrapper: ({ children }) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </MemoryRouter>
    ),
  });

  await act(() => result.current.logout.mutateAsync());
  loginAs = 'B';
  await act(() =>
    result.current.login.mutateAsync({ username: 'b@example.com', password: 'password' }),
  );

  expect(localStorage.getItem('auth_token')).toBe(TOKENS.B);
  expect(replace).not.toHaveBeenCalled();
});

it('takes the signed-out account off the screen when another tab signs in', async () => {
  await launch();
  await screen.findByText("A's chat");

  await signOutInOtherTab();
  await signInInOtherTab('B');

  expect(screen.queryByText("A's chat")).toBeNull();
  expect(replace).toHaveBeenCalledWith('/');
});

it.each([
  {
    path: 'another tab',
    signIn: async () => {
      await signOutInOtherTab();
      await signInInOtherTab('B');
    },
  },
  {
    path: 'an overlapping sign-in in this tab',
    signIn: async () => {
      loginAs = 'B';
      const { authService } = await import('@/services/authService');
      await act(async () => {
        await authService.login({ username: 'b@example.com', password: 'password' });
      });
    },
  },
])('moves the chat event feed to the account signed in by $path', async ({ signIn }) => {
  await launch();
  await vi.waitFor(() => expect(feeds).toHaveLength(1));
  const { useUIStore } = await import('@/store/uiStore');
  const openChatTab = vi.spyOn(useUIStore.getState(), 'openChatTab');

  await signIn();
  await act(async () => {
    if (!feeds[0].signal.aborted) {
      feeds[0].send({ kind: 'stream_started', chat_id: 'chat-A', message_id: 'm' });
    }
  });

  expect(openChatTab).not.toHaveBeenCalled();
  expect(feeds[0].signal.aborted).toBe(true);
  await launch();
  await vi.waitFor(() => expect(feeds.map((feed) => feed.account)).toEqual(['A', 'B']));
});
