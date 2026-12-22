// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaginatedMessages } from '@/types/api.types';
import type { Chat } from '@/types/chat.types';

const REMOTE_ID = 'vps';

async function launch({
  path = '/chat/A',
  sidebarOpen = false,
  remote = false,
  width = 1400,
  platform = '',
} = {}) {
  vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(width);
  vi.stubEnv('VITE_PLATFORM', platform);
  window.history.replaceState(null, '', path);
  const { useUIStore } = await import('./uiStore');
  useUIStore.setState({ sidebarOpen, lastThread: { kind: 'chat', id: 'A' } });
  if (remote) {
    const { useMachineStore } = await import('./machineStore');
    const { assignChatsToMachine } = await import('./machineOrigin');
    useMachineStore.setState({
      machines: [{ id: REMOTE_ID, name: 'VPS', url: 'https://vps.test', pairing: null }],
    });
    assignChatsToMachine(REMOTE_ID, ['A']);
  }
  const gate = await import('./launchGateStore');
  return { ...gate, useUIStore, isSettled: () => gate.useLaunchGateStore.getState().settled };
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
});

describe('launch gate start', () => {
  it.each([
    { launchedAs: { path: '/chat/A' }, settled: false },
    { launchedAs: { path: '/' }, settled: false },
    { launchedAs: { path: '/inbox' }, settled: true },
    { launchedAs: { remote: true }, settled: true },
    { launchedAs: { sidebarOpen: true }, settled: false },
    { launchedAs: { sidebarOpen: true, width: 390 }, settled: true },
    { launchedAs: { sidebarOpen: true, platform: 'mobile' }, settled: true },
  ])('settled is $settled for $launchedAs', async ({ launchedAs, settled }) => {
    const { isSettled } = await launch(launchedAs);
    expect(isSettled()).toBe(settled);
  });
});

describe('launch gate release', () => {
  const answered = {
    chat: () => Promise.resolve({ id: 'A' } as Chat),
    messages: () => Promise.resolve({ items: [] } as unknown as PaginatedMessages),
  };
  const failed = () => Promise.reject(new Error('offline'));

  it.each([
    { outcome: 'success', ...answered },
    { outcome: 'failure', chat: failed, messages: failed },
  ])('releases on $outcome of both reads', async ({ chat, messages }) => {
    const { isSettled, releaseLaunchGateAfter } = await launch();
    const { chatService } = await import('@/services/chatService');
    const { prefetchChatOpen } = await import('@/hooks/queries/useChatQueries');
    vi.spyOn(chatService, 'getChat').mockImplementation(chat);
    vi.spyOn(chatService, 'getMessages').mockImplementation(messages);

    const reads = prefetchChatOpen(new QueryClient(), 'A');
    const stop = releaseLaunchGateAfter(reads);
    expect(isSettled()).toBe(false);

    await reads;
    expect(isSettled()).toBe(true);
    stop();
  });

  it('releases after 4 s when the reads hang', async () => {
    const { isSettled, releaseLaunchGateAfter } = await launch();
    vi.useFakeTimers();
    releaseLaunchGateAfter(new Promise(() => {}));

    vi.advanceTimersByTime(3999);
    expect(isSettled()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(isSettled()).toBe(true);
  });

  it('stays held through other UI changes while the sidebar was open at launch', async () => {
    const { isSettled, useUIStore } = await launch({ sidebarOpen: true });
    useUIStore.setState({ currentWorkspaceChatId: 'A' });
    expect(isSettled()).toBe(false);
  });

  it.each(['sidebarOpen', 'commandMenuOpen'])('releases when %s turns true', async (key) => {
    const { isSettled, useUIStore } = await launch();
    useUIStore.setState({ [key]: true });
    expect(isSettled()).toBe(true);
  });
});
