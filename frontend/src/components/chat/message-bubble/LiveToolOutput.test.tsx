// @vitest-environment jsdom

import { fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentTool } from '@/components/chat/tools/claude/AgentTool';
import { BashTool } from '@/components/chat/tools/claude/BashTool';
import { AgentToolsContext } from '@/contexts/AgentToolsContext';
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

const nested: ToolAggregate = {
  id: 'n1',
  name: 'Agent',
  title: 'nested',
  status: 'completed',
  input: { prompt: 'go deeper', subagent_type: 'nested' },
  children: [],
};
const agent: ToolAggregate = {
  id: 'a1',
  name: 'Agent',
  title: 'first',
  status: 'started',
  input: { prompt: 'look around', subagent_type: 'first' },
  children: [
    { ...live, parentId: 'a1' },
    { ...nested, parentId: 'a1' },
  ],
};
const sibling: ToolAggregate = {
  ...agent,
  id: 'a2',
  status: 'completed',
  input: { prompt: 'look elsewhere', subagent_type: 'second' },
  children: [],
};

const savedAgents = {
  events: [
    { type: 'tool_started' as const, tool: agent },
    { type: 'tool_completed' as const, tool: { ...live, parent_id: 'a1', result: 'a.txt' } },
    {
      type: 'tool_completed' as const,
      tool: { ...nested, parent_id: 'a1', result: 'nested answer' },
    },
    { type: 'tool_completed' as const, tool: { ...sibling, result: 'second answer' } },
  ],
};

const agentCard = (tool: ToolAggregate) => (
  <AgentToolsContext value={[tool, sibling]}>
    <LiveToolOutput tool={tool} source={{ chatId: 'c1', messageId: 'm1' }} Card={AgentTool} />
  </AgentToolsContext>
);

const openModal = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Expand agent view' }));
  return within(await screen.findByRole('dialog', { name: 'Subagent detail view' }));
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

  it('loads the output of the sub-agent selected in the expanded view', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(agentCard(agent));
    const modal = await openModal();

    fireEvent.click(modal.getByRole('button', { name: /second/ }));
    expect(modal.queryByText('second answer')).toBeNull();
    fireEvent.click(modal.getByRole('button', { name: 'Load output' }));
    expect(await modal.findByText('second answer')).toBeTruthy();
  });

  it('loads the output of a nested sub-agent in its own expanded view', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(
      <AgentToolsContext value={[nested]}>
        <LiveToolOutput tool={nested} source={{ chatId: 'c1', messageId: 'm1' }} Card={AgentTool} />
      </AgentToolsContext>,
    );
    const modal = await openModal();

    fireEvent.click(modal.getByRole('button', { name: 'Load output' }));
    expect(await modal.findByText('nested answer')).toBeTruthy();
  });

  it('keeps the other sub-agents in the expanded view of a loaded card', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(agentCard(agent));
    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    await screen.findByRole('button', { name: 'Hide' });
    const modal = await openModal();

    fireEvent.click(await modal.findByRole('button', { name: 'Ran: ls' }));
    expect(modal.getByText('a.txt')).toBeTruthy();
    expect(modal.getByRole('button', { name: /second/ })).toBeTruthy();
  });

  it('follows the live status of a running tool after its output is loaded', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    const { rerender } = render(agentCard(agent));
    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    await screen.findByRole('button', { name: 'Hide' });
    expect(screen.getByRole('button', { name: /Running agent \(first\)/ })).toBeTruthy();

    rerender(agentCard({ ...agent, status: 'completed', result: 'first answer' }));
    expect(screen.getByRole('button', { name: /Agent completed \(first\)/ })).toBeTruthy();
  });
});
