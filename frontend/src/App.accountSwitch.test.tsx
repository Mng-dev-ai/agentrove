// @vitest-environment jsdom
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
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
let held: { path: string; response: Promise<Response> } | null;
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
  if (held && pathname.endsWith(held.path)) return (await held.response).clone();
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

const sentTo = (path: string) =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([url]) => new URL(String(url)).pathname.endsWith(path))
    .map(([, init]) => {
      const sent = new Headers(init?.headers).get('Authorization');
      const account = Object.keys(TOKENS).find((name) => sent === `Bearer ${TOKENS[name]}`);
      return `${init?.method} ${account}`;
    });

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
  held = null;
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

async function switchableSession(queryClient: QueryClient) {
  const { useLogout } = await import('@/hooks/useLogout');
  const { useLoginMutation } = await import('@/hooks/queries/useAuthQueries');
  const { useUpdateSettingsMutation } = await import('@/hooks/queries/useSettingsQueries');
  const { useForkChatMutation } = await import('@/hooks/queries/useChatQueries');
  const { result } = renderHook(
    () => ({
      logout: useLogout(),
      login: useLoginMutation(),
      saveSettings: useUpdateSettingsMutation(),
      fork: useForkChatMutation(),
    }),
    {
      wrapper: ({ children }) => (
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        </MemoryRouter>
      ),
    },
  );
  const switchTo = async (account: string) => {
    await act(() => result.current.logout.mutateAsync());
    loginAs = account;
    await act(() =>
      result.current.login.mutateAsync({ username: 'x@example.com', password: 'password' }),
    );
  };
  return { session: result.current, switchTo };
}

it.each([
  { account: 'A', reloads: 0 },
  { account: 'B', reloads: 1 },
])('replaces the page $reloads times when this tab signs out and in as $account', async (row) => {
  const { queryClient } = await launch();
  await screen.findByText("A's chat");
  const { switchTo } = await switchableSession(queryClient);

  await switchTo(row.account);

  expect(localStorage.getItem('auth_token')).toBe(TOKENS[row.account]);
  expect(replace).toHaveBeenCalledTimes(row.reloads);
});

it("does not save a setting of the signed-out account into the next one's", async () => {
  const { queryClient } = await launch();
  await screen.findByText("A's chat");
  const { session, switchTo } = await switchableSession(queryClient);
  let answerRead!: (response: Response) => void;
  held = { path: '/settings/', response: new Promise((resolve) => (answerRead = resolve)) };
  const saved = session.saveSettings
    .mutateAsync({ machineId: 'local', update: () => ({ github_personal_access_token: 'A' }) })
    .catch((error: unknown) => error);
  await vi.waitFor(() => expect(sentTo('/settings/')).toContain('GET A'));
  await switchTo('B');

  await act(async () => {
    answerRead(json({ settings_version: 1 }));
  });

  expect(await saved).toMatchObject({ message: 'Another account is signed in' });
  expect(new Set(sentTo('/settings/'))).toEqual(new Set(['GET A']));
});

it('replaces the page before a fork of the signed-out account is answered', async () => {
  const { queryClient } = await launch();
  await screen.findByText("A's chat");
  const { session, switchTo } = await switchableSession(queryClient);
  let answerFork!: (response: Response) => void;
  held = { path: '/fork', response: new Promise((resolve) => (answerFork = resolve)) };
  const forked = session.fork.mutateAsync('chat-A');
  await vi.waitFor(() => expect(sentTo('/fork')).toEqual(['POST A']));
  await switchTo('B');
  const replacedBefore = replace.mock.calls.length;

  await act(async () => {
    answerFork(json({ id: 'fork-A', title: "A's fork", workspace_id: 'w' }));
    await forked;
  });
  await passPersistThrottle();

  expect(replacedBefore).toBe(1);
  expect(screen.queryByText("A's fork")).toBeNull();
  expect(localStorage.getItem(CACHE_KEY)).toBeNull();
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
