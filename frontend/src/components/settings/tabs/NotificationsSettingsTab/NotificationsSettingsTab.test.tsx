// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMachineStore } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { UserSettings, UserSettingsUpdate } from '@/types/user.types';
import { NotificationsSettingsTab } from './NotificationsSettingsTab';

const REMOTE_ID = 'remote-1';

const { getSettings, updateSettings } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));

const settingsFor = (notificationsEnabled: boolean) =>
  ({ notifications_enabled: notificationsEnabled, settings_version: 1 }) as UserSettings;

vi.mock('@/services/settingsService', () => ({ settingsService: { getSettings, updateSettings } }));

beforeEach(() => {
  getSettings.mockResolvedValue(settingsFor(true));
  updateSettings.mockImplementation((_machineId: string, data: UserSettingsUpdate) =>
    Promise.resolve({ ...settingsFor(true), ...data }),
  );
  useMachineStore.setState({
    machines: [{ id: REMOTE_ID, name: 'Remote', url: 'https://remote.test', pairing: null }],
    connections: { [REMOTE_ID]: { status: 'online' } },
  });
});

afterEach(() => {
  vi.clearAllMocks();
  useMachineStore.setState({ machines: [], connections: {} });
});

describe('NotificationsSettingsTab on a remote machine', () => {
  it('shows and saves the remote machine settings, not the local ones', async () => {
    const onNotificationsEnabledChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NotificationsSettingsTab
          settings={settingsFor(false)}
          onNotificationsEnabledChange={onNotificationsEnabledChange}
          onNotifySettingChange={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByRole('combobox', { name: 'Machine' }), {
      target: { value: REMOTE_ID },
    });
    const toggle = await screen.findByRole('switch', { name: 'Notifications' });
    expect(getSettings).toHaveBeenCalledWith(REMOTE_ID);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(
        REMOTE_ID,
        expect.objectContaining({ notifications_enabled: false }),
      ),
    );
    expect(updateSettings).not.toHaveBeenCalledWith(LOCAL_MACHINE_ID, expect.anything());
    expect(onNotificationsEnabledChange).not.toHaveBeenCalled();
  });
});
