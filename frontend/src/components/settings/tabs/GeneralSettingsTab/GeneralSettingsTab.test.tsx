// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMachineStore } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { UserSettings, UserSettingsUpdate } from '@/types/user.types';
import { GeneralSettingsTab } from './GeneralSettingsTab';

const REMOTE_ID = 'remote-1';

const { getSettings, updateSettings } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));

const LOCAL_VERSION = 7;

const settingsFor = (autoSteer: boolean, settingsVersion = 1) =>
  ({
    github_personal_access_token: null,
    auto_steer_queued_messages: autoSteer,
    title_model_id: 'sonnet',
    settings_version: settingsVersion,
  }) as UserSettings;

vi.mock('@/services/settingsService', () => ({ settingsService: { getSettings, updateSettings } }));

vi.mock('@/services/instanceService', () => ({
  instanceService: {
    getInstance: () => Promise.resolve({ instance_id: 'x', capabilities: [] }),
  },
}));

vi.mock('@/services/modelService', () => ({
  modelService: { getModels: () => Promise.resolve([]) },
}));

beforeEach(() => {
  getSettings.mockImplementation((machineId: string) =>
    Promise.resolve(
      machineId === LOCAL_MACHINE_ID ? settingsFor(false, LOCAL_VERSION) : settingsFor(true),
    ),
  );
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

function renderTab() {
  const queryClient = new QueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <GeneralSettingsTab fields={[]} onDeleteAllChats={vi.fn()} />
    </QueryClientProvider>,
  );
  return queryClient;
}

describe('GeneralSettingsTab on the local machine', () => {
  it('sends the local settings version with a toggle write', async () => {
    renderTab();

    const toggle = await screen.findByRole('switch', { name: 'Auto-steer queued messages' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(LOCAL_MACHINE_ID, {
        auto_steer_queued_messages: true,
        expected_version: LOCAL_VERSION,
      }),
    );
  });

  it('restores the saved value when the write fails', async () => {
    getSettings.mockResolvedValue(settingsFor(true, LOCAL_VERSION));
    const queryClient = renderTab();

    const toggle = await screen.findByRole('switch', { name: 'Auto-steer queued messages' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    getSettings.mockRejectedValue(new Error('offline'));

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe('error'),
    );
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(updateSettings).not.toHaveBeenCalled();
  });
});

describe('GeneralSettingsTab on a remote machine', () => {
  it('shows and saves the remote machine settings, not the local ones', async () => {
    renderTab();

    fireEvent.change(screen.getByRole('combobox', { name: 'Machine' }), {
      target: { value: REMOTE_ID },
    });
    const toggle = await screen.findByRole('switch', { name: 'Auto-steer queued messages' });
    expect(getSettings).toHaveBeenCalledWith(REMOTE_ID);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith(
        REMOTE_ID,
        expect.objectContaining({ auto_steer_queued_messages: false }),
      ),
    );
    expect(updateSettings).not.toHaveBeenCalledWith(LOCAL_MACHINE_ID, expect.anything());
  });
});
