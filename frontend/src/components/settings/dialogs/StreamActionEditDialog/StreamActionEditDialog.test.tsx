// @vitest-environment jsdom

import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import type { Model } from '@/types/chat.types';
import type { StreamActionForm } from '@/types/user.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { StreamActionEditDialog } from './StreamActionEditDialog';

const { listWorkspaces, getWorkspaceResources, getModels } = vi.hoisted(() => ({
  listWorkspaces: vi.fn(),
  getWorkspaceResources: vi.fn(),
  getModels: vi.fn(),
}));

const MODELS: Model[] = [
  {
    model_id: 'sonnet',
    name: 'Sonnet',
    agent_kind: 'claude',
    context_window: 1_000_000,
    thinking_modes: [],
  },
];
const ACTION: StreamActionForm = {
  label: 'Review',
  enabled: true,
  model_id: 'sonnet',
  command: '',
  persona_name: 'Agentrove',
  permission_mode: 'default',
  thinking_mode: 'medium',
  machineId: LOCAL_MACHINE_ID,
};

vi.mock('@/services/modelService', () => ({
  modelService: { getModels },
}));

vi.mock('@/services/workspaceService', () => ({
  workspaceService: { listWorkspaces, getWorkspaceResources },
}));

function Harness() {
  const [action, setAction] = useState(ACTION);
  return (
    <StreamActionEditDialog
      isOpen
      isEditing={false}
      action={action}
      machineOptions={[]}
      personas={[]}
      error={null}
      isSaving={false}
      onClose={vi.fn()}
      onSubmit={vi.fn()}
      onActionChange={(field, value) => setAction((current) => ({ ...current, [field]: value }))}
    />
  );
}

describe('StreamActionEditDialog command field', () => {
  it('offers no slash suggestions and requests no workspace resources', async () => {
    getModels.mockResolvedValue(MODELS);
    listWorkspaces.mockResolvedValue({
      items: [{ id: 'w1' }],
      page: 1,
      per_page: 20,
      total: 1,
      pages: 1,
    });
    getWorkspaceResources.mockResolvedValue({
      builtin_slash_commands: {
        claude: [{ value: '/compact', label: 'compact', description: 'Compact the chat' }],
      },
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Harness />
      </QueryClientProvider>,
    );
    await screen.findByText('Sonnet');
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));

    fireEvent.change(screen.getByPlaceholderText('/quality-review'), {
      target: { value: '/', selectionStart: 1 },
    });

    expect(screen.queryByText('Compact the chat')).toBeNull();
    expect(getWorkspaceResources).not.toHaveBeenCalled();
  });
});

describe('StreamActionEditDialog model seed', () => {
  it('keeps a saved model whose provider is disabled, also while models load', async () => {
    let resolveModels: (models: Model[]) => void = () => {};
    getModels.mockReturnValue(new Promise((resolve) => (resolveModels = resolve)));
    listWorkspaces.mockResolvedValue({ items: [], page: 1, per_page: 20, total: 0, pages: 0 });
    const onActionChange = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <StreamActionEditDialog
          isOpen
          isEditing
          action={{ ...ACTION, model_id: 'grok-off' }}
          machineOptions={[]}
          personas={[]}
          error={null}
          isSaving={false}
          onClose={vi.fn()}
          onSubmit={vi.fn()}
          onActionChange={onActionChange}
        />
      </QueryClientProvider>,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(onActionChange).not.toHaveBeenCalled();

    await act(async () =>
      resolveModels([
        ...MODELS,
        {
          model_id: 'grok-off',
          name: 'Grok Off',
          agent_kind: 'grok',
          context_window: null,
          thinking_modes: [],
          enabled: false,
        },
      ]),
    );

    expect(await screen.findByText('Grok Off')).toBeTruthy();
    expect(onActionChange).not.toHaveBeenCalled();
  });
});
