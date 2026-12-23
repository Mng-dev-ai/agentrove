// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { EMPTY_BUILTIN_COMMANDS } from '@/config/constants';
import { ChatProvider } from '@/contexts/ChatContext';
import type { Chat } from '@/types/chat.types';
import type { SlashCommand } from '@/types/ui.types';
import { CreateSubThreadDialog } from './CreateSubThreadDialog';

const commandsOf = (name: string) => ({
  ...EMPTY_BUILTIN_COMMANDS,
  claude: [{ value: `/${name}`, label: name }] as SlashCommand[],
});

vi.mock('@/services/workspaceService', () => ({
  workspaceService: {
    getWorkspaces: () => new Promise(() => {}),
    getWorkspaceResources: (_machineId: string, workspaceId: string) =>
      Promise.resolve({ builtin_slash_commands: commandsOf(`${workspaceId}-command`) }),
  },
}));

it("suggests the parent chat's slash commands, not those of the primary pane around it", async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  Element.prototype.scrollIntoView = vi.fn();
  const splitChat = { id: 'split', title: 'Split', workspace_id: 'split' } as Chat;
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <ChatProvider chatId="primary" builtinSlashCommands={commandsOf('primary-command')}>
          <CreateSubThreadDialog parentChat={splitChat} onClose={vi.fn()} />
        </ChatProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );

  fireEvent.change(screen.getByPlaceholderText(/for commands/), { target: { value: '/' } });

  expect(await screen.findByText(/split-command/)).toBeTruthy();
  expect(screen.queryByText(/primary-command/)).toBeNull();
});
