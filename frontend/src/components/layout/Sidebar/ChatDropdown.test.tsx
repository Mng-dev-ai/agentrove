// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatDropdown } from './ChatDropdown';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useStreamStore } from '@/store/streamStore';
import type { Chat } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';

const subThread = {
  id: 'sub-1',
  title: 'Sub-thread',
  parent_chat_id: 'parent-1',
  channel_id: null,
  pinned_at: null,
  session_agent_kind: 'claude',
  last_model_id: 'sonnet',
} as Chat;

const topLevel = { ...subThread, id: 'chat-1', parent_chat_id: null } as Chat;

function renderDropdown(chat: Chat = subThread, capabilities: string[] = []) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), {
    instance_id: 'local',
    capabilities,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ChatDropdown
        chat={chat}
        position={{ top: 0, left: 0 }}
        onRename={vi.fn()}
        onDelete={vi.fn()}
        onTogglePin={vi.fn()}
        onToggleArchive={vi.fn()}
        onFork={vi.fn()}
        forkPending={false}
        onConvertToThread={vi.fn()}
        convertPending={false}
        onWorkspaceOptions={vi.fn()}
      />
    </QueryClientProvider>,
  );
}

const menuItemNames = () => screen.getAllByRole('menuitem').map((item) => item.textContent);

describe('ChatDropdown "Convert to thread"', () => {
  beforeEach(() => useStreamStore.setState({ activeStreamMetadata: [] }));

  const convertItem = () =>
    screen.getByRole('menuitem', { name: 'Convert to thread' }) as HTMLButtonElement;

  it('is offered for a sub-thread', () => {
    renderDropdown();
    expect(convertItem().disabled).toBe(false);
  });

  it('is disabled while the sub-thread is running', () => {
    useStreamStore.setState({
      activeStreamMetadata: [{ chatId: 'sub-1', messageId: 'm-1', startTime: 0 }],
    });
    renderDropdown();
    expect(convertItem().disabled).toBe(true);
  });
});

describe('ChatDropdown "Copy chat ID"', () => {
  it('writes the chat id to the clipboard', () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    renderDropdown();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy chat ID' }));
    expect(writeText).toHaveBeenCalledWith('sub-1');
    vi.unstubAllGlobals();
  });
});

describe('ChatDropdown "Archive"', () => {
  it('is offered on a top-level chat when the machine can archive', () => {
    renderDropdown(topLevel, ['chat_archive']);
    expect(menuItemNames()).toEqual(expect.arrayContaining(['Pin', 'Archive']));
  });

  it('is hidden without the capability and on a sub-thread', () => {
    renderDropdown(topLevel);
    expect(menuItemNames()).not.toContain('Archive');
    cleanup();
    renderDropdown(subThread, ['chat_archive']);
    expect(menuItemNames()).not.toContain('Archive');
  });

  it('reads Unarchive and hides Pin on an archived chat', () => {
    renderDropdown({ ...topLevel, archived_at: '2026-12-01T00:00:00Z' }, ['chat_archive']);
    expect(menuItemNames()).toContain('Unarchive');
    expect(menuItemNames()).not.toContain('Pin');
  });
});
