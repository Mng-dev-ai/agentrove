// @vitest-environment jsdom

import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BashTool } from '@/components/chat/tools/claude/BashTool';
import { chatService } from '@/services/chatService';
import type { ToolAggregate } from '@/types/tools.types';
import { LiveToolOutput } from './LiveToolOutput';

const live: ToolAggregate = {
  id: 't1',
  name: 'Bash',
  title: 'ls',
  status: 'completed',
  input: { command: 'ls' },
  children: [],
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('LiveToolOutput', () => {
  it('requests the render on every load and keeps nothing after Hide', async () => {
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_completed', tool: { ...live, result: 'a.txt' } }],
    });
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <LiveToolOutput tool={live} source={{ chatId: 'c1', messageId: 'm1' }} Card={BashTool} />
      </QueryClientProvider>,
    );
    expect(getMessageRender).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Ran: ls' })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(screen.queryByText('a.txt')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
  });
});
