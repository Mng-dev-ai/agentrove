// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import type { ChannelMessage } from '@/types/channel.types';
import type { Chat } from '@/types/chat.types';
import type { LastThread } from '@/types/ui.types';
import type { User } from '@/types/user.types';

const tauri = vi.hoisted(() => ({
  isTauri: true,
  isMobileApp: false,
  token: null as string | null,
  invoke: vi.fn(),
  show: vi.fn(),
  statusShownAtReveal: [] as boolean[],
}));

// react-dom keeps the setTimeout it finds at import, so it is wrapped before the imports run.
const timers = vi.hoisted(() => {
  const state = { held: false };
  const { setTimeout } = globalThis;
  vi.stubGlobal('setTimeout', (...args: Parameters<typeof setTimeout>) =>
    state.held ? undefined : setTimeout(...args),
  );
  return state;
});

vi.stubGlobal('fetch', () => Promise.reject(new TypeError('fetch failed')));

const pages = vi.hoisted(() => ({ evaluated: new Set<string>(), rendered: new Set<string>() }));

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => tauri.isTauri,
  invoke: tauri.invoke,
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ show: tauri.show }),
}));

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobileApp: () => tauri.isMobileApp,
}));

vi.mock('@/utils/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/storage')>();
  return {
    ...actual,
    authStorage: {
      ...actual.authStorage,
      hydrate: () => Promise.resolve(),
      getToken: () => tauri.token ?? actual.authStorage.getToken(),
    },
  };
});

vi.mock('@/pages/LoginPage/LoginPage', () => ({
  LoginPage: () => <p>login form</p>,
}));

// vi.doMock after vi.resetModules re-runs the factory per test; vi.mock results survive the reset.
function mockPage(name: string) {
  vi.doMock(`@/pages/${name}/${name}`, () => {
    pages.evaluated.add(name);
    return {
      [name]: () => {
        pages.rendered.add(name);
        return null;
      },
    };
  });
}

function deferInvoke() {
  let resolve!: (port: number) => void;
  let reject!: (error: unknown) => void;
  tauri.invoke.mockImplementation(
    () =>
      new Promise<number>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  return { resolve: (port: number) => resolve(port), reject: (error: unknown) => reject(error) };
}

async function renderApp({
  strict = false,
  lastThread = null,
  sidebarOpen = true,
  user,
}: {
  strict?: boolean;
  lastThread?: LastThread | null;
  sidebarOpen?: boolean;
  user?: User;
} = {}) {
  const { useUIStore } = await import('@/store/uiStore');
  useUIStore.setState({ lastThread, sidebarOpen });
  const { default: App } = await import('./App');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData([queryKeys.auth.user], user);
  const wrap = (node: ReactNode) => (strict ? <StrictMode>{node}</StrictMode> : node);
  await act(async () => {
    render(
      wrap(
        <QueryClientProvider client={client}>
          <App />
        </QueryClientProvider>,
      ),
    );
  });
}

beforeAll(async () => {
  await import('./App');
});

describe('App desktop startup', () => {
  beforeEach(async () => {
    await vi.dynamicImportSettled();
    vi.resetModules();
    tauri.isTauri = true;
    tauri.token = null;
    mockPage('HomePage');
    mockPage('ChatPage');
    mockPage('ChannelPage');
    localStorage.clear();
    tauri.invoke.mockReset();
    tauri.statusShownAtReveal.length = 0;
    tauri.show.mockReset().mockImplementation(() => {
      tauri.statusShownAtReveal.push(screen.queryByRole('status') !== null);
      return Promise.resolve();
    });
    pages.evaluated.clear();
    pages.rendered.clear();
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('shows the window over the committed loading screen while the port is pending', async () => {
    deferInvoke();
    await renderApp();

    expect(tauri.invoke).toHaveBeenCalledWith('get_backend_port');
    expect(tauri.show).toHaveBeenCalledTimes(1);
    expect(tauri.statusShownAtReveal).toEqual([true]);
  });

  it('does not show the window again once the port resolves', async () => {
    const port = deferInvoke();
    await renderApp();

    await act(async () => port.resolve(4321));

    expect(await screen.findByText('login form')).toBeTruthy();
    expect(tauri.show).toHaveBeenCalledTimes(1);
  });

  it('renders the error card in the already shown window when the port rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const port = deferInvoke();
    await renderApp();

    await act(async () => port.reject('readyz timeout'));

    expect(screen.getByText(/Desktop backend failed to start/)).toBeTruthy();
    expect(tauri.show).toHaveBeenCalledTimes(1);
  });

  it('shows the window once under StrictMode', async () => {
    deferInvoke();
    await renderApp({ strict: true });

    expect(tauri.show).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: 'chat' as const, page: 'ChatPage', other: 'ChannelPage' },
    { kind: 'channel' as const, page: 'ChannelPage', other: 'ChatPage' },
  ])('preloads $page for a last $kind thread while the port is pending', async (row) => {
    deferInvoke();
    await renderApp({ lastThread: { kind: row.kind, id: 'thread-1' } });

    await vi.waitFor(() => expect(pages.evaluated.has(row.page)).toBe(true));
    expect(pages.evaluated.has('HomePage')).toBe(true);
    expect(pages.evaluated.has(row.other)).toBe(false);
    expect(pages.rendered.size).toBe(0);
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('reveals the preloaded page without waiting for a timer', async () => {
    tauri.token = 'token';
    vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(() => {}));
    const port = deferInvoke();
    await renderApp({ user: { id: 'user-1' } as User });
    await vi.waitFor(() => expect(pages.evaluated.has('HomePage')).toBe(true));

    onTestFinished(() => {
      timers.held = false;
    });
    timers.held = true;
    port.resolve(4321);

    await vi.waitFor(() => expect(pages.rendered.has('HomePage')).toBe(true));
    await vi.waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });
});

describe('App signed-in web launch', () => {
  const requests = vi.hoisted(() => ({ chats: [] as string[], messages: [] as string[] }));

  beforeEach(async () => {
    await vi.dynamicImportSettled();
    vi.resetModules();
    mockPage('HomePage');
    mockPage('ChatPage');
    mockPage('InboxPage');
    localStorage.clear();
    tauri.isTauri = false;
    tauri.token = 'token';
    const { chatService } = await import('@/services/chatService');
    vi.spyOn(chatService, 'getChat').mockImplementation((chatId) => {
      requests.chats.push(chatId);
      return new Promise(() => {});
    });
    vi.spyOn(chatService, 'getMessages').mockImplementation((chatId) => {
      requests.messages.push(chatId);
      return new Promise(() => {});
    });
    requests.chats.length = 0;
    requests.messages.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
  });

  it('prefetches the last chat when launched at the root', async () => {
    window.history.replaceState(null, '', '/');
    await renderApp({ lastThread: { kind: 'chat', id: 'A' } });

    expect(requests.chats).toContain('A');
    expect(requests.messages).toContain('A');
  });

  it.each([
    { path: '/', lastThread: { kind: 'channel' as const, id: 'C' } },
    { path: '/channels/C', lastThread: null },
  ])(
    'reads a channel launched at $path before its detail answers',
    async ({ path, lastThread }) => {
      mockPage('ChannelPage');
      const { channelService } = await import('@/services/channelService');
      const { useChannelStore } = await import('@/store/channelStore');
      const getChannel = vi
        .spyOn(channelService, 'getChannel')
        .mockReturnValue(new Promise(() => {}));
      vi.spyOn(channelService, 'listMessages').mockResolvedValue([
        { id: 'm1', channel_id: 'C', seq: 1, version: 1 } as ChannelMessage,
      ]);
      window.history.replaceState(null, '', path);
      await renderApp({ lastThread });

      expect(getChannel).toHaveBeenCalledWith('C');
      expect(useChannelStore.getState().channels.C).toMatchObject({
        synced: true,
        messages: { m1: { seq: 1 } },
      });
    },
  );

  it.each(['/chat/B', '/inbox'])('makes no request for the last chat at %s', async (path) => {
    window.history.replaceState(null, '', path);
    await renderApp({ lastThread: { kind: 'chat', id: 'A' } });

    expect(requests.chats).not.toContain('A');
    expect(requests.messages).not.toContain('A');
  });

  describe('held at the root for chat A', () => {
    const heldLaunch = { lastThread: { kind: 'chat' as const, id: 'A' }, sidebarOpen: false };

    async function isSettled() {
      const { useLaunchGateStore } = await import('@/store/launchGateStore');
      return useLaunchGateStore.getState().settled;
    }

    beforeEach(() => mockPage('ChannelPage'));

    it.each([
      { path: '/inbox', page: 'InboxPage', settled: true },
      { path: '/channels/C', page: 'ChannelPage', settled: true },
      { path: '/chat/B', page: 'ChatPage', settled: true },
      { path: '/chat/A', page: 'ChatPage', settled: false },
    ])('has settled: $settled after going to $path', async ({ path, page, settled }) => {
      await renderApp(heldLaunch);
      expect(await isSettled()).toBe(false);

      pages.rendered.clear();
      await act(async () => {
        window.history.pushState(null, '', path);
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      await vi.waitFor(() => expect(pages.rendered.has(page)).toBe(true));

      expect(await isSettled()).toBe(settled);
    });

    it('settles a signed-out start', async () => {
      tauri.token = null;
      await renderApp(heldLaunch);

      expect(await screen.findByText('login form')).toBeTruthy();
      expect(await isSettled()).toBe(true);
    });

    it('requests the active streams at mount and not again once both reads settle', async () => {
      const { chatService } = await import('@/services/chatService');
      const getActiveStreams = vi.spyOn(chatService, 'getActiveStreams').mockResolvedValue([]);
      let answerChat!: (chat: Chat) => void;
      let failMessages!: (error: Error) => void;
      vi.mocked(chatService.getChat).mockReturnValue(
        new Promise((resolve) => (answerChat = resolve)),
      );
      vi.mocked(chatService.getMessages).mockReturnValue(
        new Promise((_, reject) => (failMessages = reject)),
      );
      await renderApp(heldLaunch);

      expect(getActiveStreams).toHaveBeenCalledTimes(1);

      await act(async () => answerChat({ id: 'A' } as Chat));
      expect(await isSettled()).toBe(false);

      await act(async () => failMessages(new Error('offline')));
      await vi.waitFor(async () => expect(await isSettled()).toBe(true));
      expect(getActiveStreams).toHaveBeenCalledTimes(1);
    });
  });
});

describe('App phone launch', () => {
  const token = (id: string, exp: number) =>
    `h.${btoa(JSON.stringify({ sub: 'user-a', id, exp }))}.s`;
  const expired = token('stored', 1);
  const fresh = token('renewed', 4_102_444_800);
  let accepted: string[];
  let refresh: () => Promise<Response>;

  const requests = (path: string) =>
    vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).endsWith(path))
      .map(([, init]) => new Headers(init?.headers).get('Authorization')?.slice('Bearer '.length));

  async function openHome() {
    await renderApp();
    await vi.waitFor(() => expect(pages.rendered.has('HomePage')).toBe(true));
  }

  // The mocked storage module outlives vi.resetModules, and so does its token cache.
  async function storeTokens(access: string | null) {
    localStorage.clear();
    if (access) {
      localStorage.setItem('auth_token', access);
      localStorage.setItem('refresh_token', 'refresh-a');
    }
    const { authStorage } = await import('@/utils/storage');
    authStorage.reload();
  }

  beforeEach(async () => {
    await vi.dynamicImportSettled();
    vi.resetModules();
    mockPage('HomePage');
    pages.rendered.clear();
    tauri.isTauri = false;
    tauri.isMobileApp = true;
    tauri.token = null;
    await storeTokens(expired);
    tauri.show.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_name: string, callback: () => unknown) => callback() },
    });
    accepted = [fresh];
    refresh = async () => Response.json({ access_token: fresh, refresh_token: 'next-a' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).endsWith('/auth/jwt/refresh')) return refresh();
      const sent = new Headers(init?.headers).get('Authorization');
      if (!accepted.some((value) => sent === `Bearer ${value}`)) {
        return Response.json({ detail: 'expired' }, { status: 401 });
      }
      if (String(url).endsWith('/auth/me')) return Response.json({ id: 'user-a' });
      if (String(url).endsWith('/active-streams')) return Response.json([]);
      return new Promise<Response>(() => {});
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await storeTokens(null);
    tauri.isMobileApp = false;
    window.history.replaceState(null, '', '/');
  });

  it('renews an expired token once and sends the first GETs with the new one', async () => {
    await openHome();

    expect(requests('/auth/jwt/refresh')).toHaveLength(1);
    expect(requests('/auth/me')).toEqual([fresh]);
    expect(requests('/active-streams')).toEqual([fresh]);
  });

  it('refreshes once when a fast clock makes every token look expired', async () => {
    const minutesAgo = Math.floor(Date.now() / 1000) - 5 * 60;
    const stored = token('stored', minutesAgo);
    const renewed = token('renewed', minutesAgo);
    await storeTokens(stored);
    accepted = [stored, renewed];
    refresh = async () => Response.json({ access_token: renewed, refresh_token: 'next-a' });
    await openHome();
    const { apiClient } = await import('@/lib/api');
    await Promise.all([apiClient.get('/auth/me'), apiClient.get('/auth/me')]);

    expect(requests('/auth/me')).toEqual([renewed, renewed, renewed]);
    expect(requests('/auth/jwt/refresh')).toHaveLength(1);
  });

  it('sends nothing when signed out', async () => {
    await storeTokens(null);
    await renderApp();

    expect(await screen.findByText('login form')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('sends GETs again after a signed-out launch and a sign-in', async () => {
    await storeTokens(null);
    await renderApp();
    await screen.findByText('login form');
    const { authStorage } = await import('@/utils/storage');
    const { apiClient } = await import('@/lib/api');

    await authStorage.setTokens(fresh, 'refresh-a');

    await expect(apiClient.get('/auth/me')).resolves.toEqual({ id: 'user-a' });
  });

  it('does not renew at launch outside the mobile app', async () => {
    tauri.isMobileApp = false;
    await openHome();

    expect(requests('/auth/me')).toEqual([expired, fresh]);
  });

  it('sends a valid token at launch without a refresh', async () => {
    await storeTokens(fresh);
    await openHome();

    expect(requests('/auth/me')).toEqual([fresh]);
    expect(requests('/auth/jwt/refresh')).toEqual([]);
  });

  it('opens and stays signed in when the refresh cannot reach the server', async () => {
    let failRefresh!: (error: Error) => void;
    refresh = () => new Promise((_, reject) => (failRefresh = reject));
    accepted = [expired];
    await renderApp();
    failRefresh(new TypeError('Load failed'));
    await vi.waitFor(() => expect(pages.rendered.has('HomePage')).toBe(true));

    expect(requests('/auth/me')).toEqual([expired]);
    expect(localStorage.getItem('refresh_token')).toBe('refresh-a');
    expect(screen.queryByText('login form')).toBeNull();
  });
});
