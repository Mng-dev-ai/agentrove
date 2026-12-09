// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMachineStore } from '@/store/machineStore';
import type { Model } from '@/types/chat.types';
import type { UserSettings, UserSettingsUpdate } from '@/types/user.types';
import { ProvidersSettingsTab } from './ProvidersSettingsTab';

const REMOTE_ID = 'remote-1';

const { server, getInstance } = vi.hoisted(() => ({
  server: {
    disabled: [] as string[],
    version: 0,
    conflicts: 0,
    patches: [] as { machineId: string; data: UserSettingsUpdate; respond: () => void }[],
    fetched: [] as string[],
  },
  getInstance: vi.fn(),
}));

const model = (model_id: string, extra: Partial<Model> = {}): Model => ({
  model_id,
  name: model_id,
  agent_kind: 'opencode',
  context_window: null,
  thinking_modes: [],
  ...extra,
});

const MODELS: Model[] = [
  model('sonnet', { agent_kind: 'claude', provider: 'claude' }),
  model('old', { agent_kind: 'claude', provider: 'claude', legacy: true }),
  model('opencode:opencode/a', { provider: 'opencode:opencode', provider_label: 'OpenCode' }),
  model('opencode:opencode/b', { provider: 'opencode:opencode', provider_label: 'OpenCode' }),
  model('opencode:openrouter/c', { provider: 'opencode:openrouter', provider_label: 'Openrouter' }),
  // A kind this frontend doesn't know, as a newer or older backend may send.
  model('cursor-x', { agent_kind: 'cursor', provider: 'cursor' } as unknown as Partial<Model>),
];

const snapshot = () =>
  ({ disabled_providers: server.disabled, settings_version: server.version }) as UserSettings;

vi.mock('@/services/modelService', () => ({
  modelService: {
    getModels: (machineId: string) => {
      server.fetched.push(`models:${machineId}`);
      return Promise.resolve(MODELS);
    },
  },
}));

vi.mock('@/services/instanceService', () => ({ instanceService: { getInstance } }));

vi.mock('@/services/settingsService', () => ({
  settingsService: {
    getSettings: (machineId: string) => {
      server.fetched.push(`settings:${machineId}`);
      return Promise.resolve(snapshot());
    },
    updateSettings: (machineId: string, data: UserSettingsUpdate) =>
      new Promise<UserSettings>((resolve, reject) => {
        server.patches.push({
          machineId,
          data,
          respond: () => {
            if (data.expected_version !== server.version) {
              server.conflicts += 1;
              reject(new Error('409'));
              return;
            }
            server.disabled = data.disabled_providers ?? [];
            server.version += 1;
            resolve(snapshot());
          },
        });
      }),
  },
}));

function renderTab(capabilities: string[] = ['provider_toggles']) {
  getInstance.mockResolvedValue({ instance_id: 'local', capabilities });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProvidersSettingsTab />
    </QueryClientProvider>,
  );
}

const toggle = (name: string) => screen.getByRole('switch', { name });
const isOn = (name: string) => toggle(name).getAttribute('aria-checked') === 'true';

async function respondToNextPatch(index: number) {
  await waitFor(() => expect(server.patches).toHaveLength(index + 1));
  await act(async () => server.patches[index].respond());
}

beforeEach(() => {
  Object.assign(server, { disabled: [], version: 0, conflicts: 0, patches: [], fetched: [] });
});

afterEach(() => {
  useMachineStore.setState({ machines: [], connections: {} });
});

describe('ProvidersSettingsTab', () => {
  it('lists agents and OpenCode providers with their current model counts', async () => {
    renderTab();
    expect(await screen.findByText('1 model')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /OpenCode 3 of 3 models/ }));

    expect(screen.getByText('2 models')).toBeTruthy();
    expect(toggle('Openrouter (OpenCode)')).toBeTruthy();
    expect(screen.getAllByRole('switch').map((sw) => sw.getAttribute('aria-label'))).toEqual([
      'Claude',
      'OpenCode',
      'OpenCode (OpenCode)',
      'Openrouter (OpenCode)',
    ]);
  });

  it('keeps a provider value while OpenCode is off and back on', async () => {
    server.disabled = ['opencode:openrouter'];
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /OpenCode 2 of 3 models/ }));
    await waitFor(() => expect((toggle('OpenCode') as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(toggle('OpenCode'));
    await respondToNextPatch(0);
    expect((toggle('Openrouter (OpenCode)') as HTMLButtonElement).disabled).toBe(true);
    expect(isOn('Openrouter (OpenCode)')).toBe(false);

    fireEvent.click(toggle('OpenCode'));
    await respondToNextPatch(1);
    expect(server.disabled).toEqual(['opencode:openrouter']);
    expect(isOn('Openrouter (OpenCode)')).toBe(false);
    expect(isOn('OpenCode (OpenCode)')).toBe(true);
  });

  it('persists two quick toggles without reverting either switch', async () => {
    renderTab();
    await waitFor(() => expect((toggle('Claude') as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(toggle('Claude'));
    fireEvent.click(toggle('OpenCode'));
    await respondToNextPatch(0);
    expect(isOn('Claude')).toBe(false);
    expect(isOn('OpenCode')).toBe(false);
    await respondToNextPatch(1);

    expect(server.disabled).toEqual(['claude', 'opencode']);
    expect(server.conflicts).toBe(0);
    expect(isOn('Claude')).toBe(false);
    expect(isOn('OpenCode')).toBe(false);
  });

  it('sends nothing when the machine lacks provider toggles', async () => {
    renderTab([]);
    expect(await screen.findByText('Update this machine to choose its providers.')).toBeTruthy();
    await screen.findByText('1 model');

    fireEvent.click(toggle('Claude'));

    expect((toggle('Claude') as HTMLButtonElement).disabled).toBe(true);
    expect(server.patches).toHaveLength(0);
  });

  it('shows the update note only once the machine answers without provider toggles', async () => {
    let answer: (instance: { instance_id: string; capabilities: string[] }) => void = () => {};
    getInstance.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ProvidersSettingsTab />
      </QueryClientProvider>,
    );
    await screen.findByText('1 model');

    expect(screen.queryByText('Update this machine to choose its providers.')).toBeNull();
    expect((toggle('Claude') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => answer({ instance_id: 'local', capabilities: [] }));
    expect(await screen.findByText('Update this machine to choose its providers.')).toBeTruthy();
  });

  it('reads and writes the selected remote machine', async () => {
    useMachineStore.setState({
      machines: [{ id: REMOTE_ID, name: 'Remote', url: 'https://remote.test', pairing: null }],
      connections: { [REMOTE_ID]: { status: 'online' } },
    });
    renderTab();

    fireEvent.change(screen.getByRole('combobox', { name: 'Machine' }), {
      target: { value: REMOTE_ID },
    });
    await waitFor(() => expect((toggle('Claude') as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(toggle('Claude'));
    await respondToNextPatch(0);

    expect(server.patches[0].machineId).toBe(REMOTE_ID);
    expect(server.fetched).toEqual(
      expect.arrayContaining([`settings:${REMOTE_ID}`, `models:${REMOTE_ID}`]),
    );
  });
});
