// @vitest-environment jsdom
import { MemoryRouter, useLocation } from 'react-router-dom';
import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useUIStore } from '@/store/uiStore';
import { usePushNotifications } from './usePushNotifications';

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => true,
  invoke: vi.fn(() => Promise.resolve({ path: '/chat/X' })),
  addPluginListener: vi.fn(() => Promise.resolve({ unregister: vi.fn() })),
}));

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobileApp: () => true,
}));

vi.mock('@/hooks/queries/useSettingsQueries', () => ({
  useSettingsQuery: () => ({ data: { notifications_enabled: false } }),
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
});
