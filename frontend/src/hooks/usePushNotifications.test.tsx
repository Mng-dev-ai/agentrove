// @vitest-environment jsdom
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import { usePushNotifications } from './usePushNotifications';

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn((command: string) =>
    Promise.resolve(command === 'plugin:push|register' ? { token: null } : { path: '/chat/X' }),
  ),
  addPluginListener: vi.fn(() => Promise.resolve({ unregister: vi.fn() })),
}));

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobileApp: () => true,
}));

vi.mock('@/hooks/queries/useSettingsQueries', () => ({
  useSettingsQuery: () => ({ data: { notifications_enabled: true } }),
}));

function PushHost() {
  usePushNotifications(true);
  return <p>{useLocation().pathname}</p>;
}

describe('usePushNotifications', () => {
  beforeEach(() => {
    useUIStore.setState({
      sidebarOpen: true,
      currentWorkspaceChatId: 'other',
      layoutsByChat: { X: { openTabs: ['agent:primary', 'diff'], visibleLayout: [['diff']] } },
    });
  });

  afterEach(() => useLaunchGateStore.setState({ settled: true }));

  it('opens a tapped chat on its conversation with the drawer closed', async () => {
    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <PushHost />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('/chat/X')).toBeTruthy());
    const state = useUIStore.getState();
    expect(state.sidebarOpen).toBe(false);
    expect(state.layoutsByChat.X).toEqual({
      openTabs: ['agent:primary'],
      visibleLayout: [['agent:primary']],
    });
  });

  it('routes a tap while the launch is held and registers only once it settles', async () => {
    vi.mocked(invoke).mockClear();
    useLaunchGateStore.setState({ settled: false });
    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <PushHost />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('/chat/X')).toBeTruthy());
    expect(invoke).not.toHaveBeenCalledWith('plugin:push|register');

    act(() => useLaunchGateStore.getState().release());
    expect(invoke).toHaveBeenCalledWith('plugin:push|register');
  });
});
