// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LastThread } from '@/types/ui.types';

const tauri = vi.hoisted(() => ({
  isTauri: true,
  token: null as string | null,
  invoke: vi.fn(),
  show: vi.fn(),
  statusShownAtReveal: [] as boolean[],
}));

const pages = vi.hoisted(() => ({ evaluated: new Set<string>(), rendered: new Set<string>() }));

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => tauri.isTauri,
  invoke: tauri.invoke,
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ show: tauri.show }),
}));

vi.mock('@/utils/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/storage')>();
  return {
    ...actual,
    authStorage: {
      ...actual.authStorage,
      hydrate: () => Promise.resolve(),
      getToken: () => tauri.token,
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
}: { strict?: boolean; lastThread?: LastThread | null } = {}) {
  const { useUIStore } = await import('@/store/uiStore');
  useUIStore.setState({ lastThread });
  const { default: App } = await import('./App');
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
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

describe('App desktop startup', () => {
  beforeEach(() => {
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
});

describe('App signed-in web launch', () => {
  const requests = vi.hoisted(() => ({ chats: [] as string[], messages: [] as string[] }));

  beforeEach(async () => {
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

  it.each(['/chat/B', '/inbox'])('makes no request for the last chat at %s', async (path) => {
    window.history.replaceState(null, '', path);
    await renderApp({ lastThread: { kind: 'chat', id: 'A' } });

    expect(requests.chats).not.toContain('A');
    expect(requests.messages).not.toContain('A');
  });
});
