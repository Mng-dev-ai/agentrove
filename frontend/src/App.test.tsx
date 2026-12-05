// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LastThread } from '@/types/ui.types';

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(),
  show: vi.fn(),
  statusShownAtReveal: [] as boolean[],
}));

const pages = vi.hoisted(() => ({ evaluated: new Set<string>(), rendered: new Set<string>() }));

vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tauri-apps/api/core')>()),
  isTauri: () => true,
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
      getToken: () => null,
    },
  };
});

vi.mock('@/pages/HomePage/HomePage', () => {
  pages.evaluated.add('HomePage');
  return { HomePage: () => null };
});

vi.mock('@/pages/ChatPage/ChatPage', () => {
  pages.evaluated.add('ChatPage');
  return {
    ChatPage: () => {
      pages.rendered.add('ChatPage');
      return null;
    },
  };
});

vi.mock('@/pages/ChannelPage/ChannelPage', () => {
  pages.evaluated.add('ChannelPage');
  return {
    ChannelPage: () => {
      pages.rendered.add('ChannelPage');
      return null;
    },
  };
});

vi.mock('@/pages/LoginPage/LoginPage', () => ({
  LoginPage: () => <p>login form</p>,
}));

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
    expect(pages.evaluated.has(row.other)).toBe(false);
    expect(pages.rendered.size).toBe(0);
    expect(screen.getByRole('status')).toBeTruthy();
  });
});
