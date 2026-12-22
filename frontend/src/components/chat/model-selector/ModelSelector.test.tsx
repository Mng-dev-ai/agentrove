// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Model } from '@/types/chat.types';
import { useAuthStore } from '@/store/authStore';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useModelStore } from '@/store/modelStore';
import { ModelSelector, type ModelSelectorProps } from './ModelSelector';
import styles from './ModelSelector.module.scss';

const models: Model[] = [
  {
    model_id: 'opencode:opencode/minimax-m3',
    name: 'MiniMax M3',
    agent_kind: 'opencode',
    context_window: 512_000,
    thinking_modes: [],
  },
  {
    model_id: 'opencode:opencode/minimax-m2.7',
    name: 'MiniMax M2.7',
    agent_kind: 'opencode',
    context_window: 204_800,
    legacy: true,
    thinking_modes: [],
  },
  {
    model_id: 'opencode:openrouter/router-x',
    name: 'Router X',
    agent_kind: 'opencode',
    context_window: 128_000,
    thinking_modes: [],
    enabled: false,
  },
];
const [current, legacy, disabled] = models;

vi.mock('@/services/modelService', () => ({
  modelService: { getModels: () => Promise.resolve(models) },
}));

async function openSelector(
  selectedModelId: string,
  onSubmit?: () => void,
  agents?: ModelSelectorProps['agents'],
) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit?.();
        }}
      >
        <ModelSelector selectedModelId={selectedModelId} onModelChange={vi.fn()} agents={agents} />
      </form>
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole('button', { expanded: false }));
  return within(screen.getByRole('listbox'));
}

beforeEach(() => {
  useAuthStore.setState({ isAuthenticated: true });
  useModelStore.setState({ modelByChat: {}, favoriteModelIds: [] });
});

afterEach(() => useLaunchGateStore.setState({ settled: true }));

it('shows the loading pill, not an empty list, while the launch is held', () => {
  useLaunchGateStore.setState({ settled: false });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <ModelSelector selectedModelId={current.model_id} onModelChange={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.queryByText('No models')).toBeNull();
  expect(container.getElementsByClassName(styles['status-pill'])).toHaveLength(1);
});

describe('ModelSelector legacy models', () => {
  it('hides a legacy model that is neither selected nor favorited', async () => {
    const list = await openSelector(current.model_id);
    expect(list.getByText(current.name)).toBeTruthy();
    expect(list.queryByText(legacy.name)).toBeNull();
  });

  it('lists a legacy model while it is the selected model', async () => {
    const list = await openSelector(legacy.model_id);
    expect(list.getByText(legacy.name)).toBeTruthy();
  });

  it('lists a legacy model the user has favorited', async () => {
    useModelStore.setState({ favoriteModelIds: [legacy.model_id] });
    const list = await openSelector(current.model_id);
    expect(list.getByText(legacy.name)).toBeTruthy();
  });
});

describe('ModelSelector disabled providers', () => {
  it('hides a disabled model even when favorited', async () => {
    useModelStore.setState({ favoriteModelIds: [disabled.model_id] });
    const list = await openSelector(current.model_id);
    expect(list.queryByText(disabled.name)).toBeNull();
  });

  it('lists a disabled model while it is the selected model', async () => {
    const list = await openSelector(disabled.model_id);
    expect(list.getByText(disabled.name)).toBeTruthy();
  });

  it('lists a disabled agent without a + to add it again', async () => {
    const list = await openSelector(current.model_id, undefined, {
      modelIds: [current.model_id, disabled.model_id],
      onAdd: vi.fn(),
      onRemove: vi.fn(),
    });
    expect(list.getByText(disabled.name)).toBeTruthy();
    expect(list.getByRole('button', { name: `Add ${current.name} as another agent` })).toBeTruthy();
    expect(
      list.queryByRole('button', { name: `Add ${disabled.name} as another agent` }),
    ).toBeNull();
  });
});

describe('ModelSelector filter inside a form', () => {
  it('does not submit the enclosing form on Enter or when clearing the filter', async () => {
    const onSubmit = vi.fn();
    await openSelector(current.model_id, onSubmit);
    const filter = screen.getByPlaceholderText('Filter...');

    expect(fireEvent.keyDown(filter, { key: 'Enter' })).toBe(false);

    fireEvent.change(filter, { target: { value: 'minimax' } });
    expect(fireEvent.keyDown(filter, { key: 'Enter' })).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
