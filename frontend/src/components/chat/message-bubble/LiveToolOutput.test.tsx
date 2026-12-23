// @vitest-environment jsdom

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentTool } from '@/components/chat/tools/claude/AgentTool';
import { ExecuteTool } from '@/components/chat/tools/antigravity/ExecuteTool';
import { BashTool } from '@/components/chat/tools/claude/BashTool';
import { MCPTool } from '@/components/chat/tools/claude/MCPTool';
import { EditTool } from '@/components/chat/tools/codex/EditTool';
import { GuardianReviewTool } from '@/components/chat/tools/codex/GuardianReviewTool';
import { ToolCardExpandedContext } from '@/components/chat/tools/common/ToolCard/ToolCardExpandedContext';
import { AgentToolsContext } from '@/contexts/AgentToolsContext';
import { chatService } from '@/services/chatService';
import type { AssistantStreamEvent } from '@/types/chat.types';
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

const stubRenderResponse = (events: AssistantStreamEvent[]) => {
  const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ events })));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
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
  vi.unstubAllGlobals();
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

  it('requests only the output of its own tool, without the parent events', async () => {
    const fetchMock = stubRenderResponse([savedAgents.events[1]]);
    render(
      <LiveToolOutput
        tool={{ ...live, parentId: 'a1' }}
        source={{ chatId: 'c1', messageId: 'm1' }}
        Card={BashTool}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const { pathname, searchParams } = new URL(String(fetchMock.mock.lastCall![0]));
    expect(pathname).toMatch(/\/chat\/messages\/m1\/render$/);
    expect(searchParams.get('tool_id')).toBe('t1');
  });

  it('picks its own output from the whole render an older backend returns', async () => {
    stubRenderResponse(savedAgents.events);
    render(
      <LiveToolOutput
        tool={{ ...live, parentId: 'a1' }}
        source={{ chatId: 'c1', messageId: 'm1' }}
        Card={BashTool}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByText('a.txt')).toBeTruthy();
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

  it('shows the file and diff of a failed Codex edit after loading', async () => {
    const edit: ToolAggregate = {
      ...live,
      name: 'edit',
      title: 'Editing files',
      status: 'failed',
      input: null,
      error: 'patch rejected',
    };
    const diffs = [{ path: '/workspace/app.py', oldText: 'old line\n', newText: 'new line\n' }];
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_failed', tool: { ...edit, result: { diffs } } }],
    });
    render(
      <LiveToolOutput
        tool={edit}
        source={{ chatId: 'c1', messageId: 'm1' }}
        Card={EditTool}
        agentKind="codex"
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByRole('button', { name: 'Failed to edit app.py' })).toBeTruthy();
    expect(screen.getByText('new line')).toBeTruthy();
    expect(screen.getByText('patch rejected')).toBeTruthy();
  });

  it('shows the verdict of a denied Codex review after loading', async () => {
    const action = { type: 'command', command: 'rm -rf build' };
    const review: ToolAggregate = {
      ...live,
      name: 'think',
      title: 'Guardian Review',
      status: 'failed',
      input: { review: { status: 'inProgress' }, action },
      error: "{'review': {'status': 'denied'}}",
    };
    const result = { review: { status: 'denied', rationale: 'Deletes files' }, action };
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_failed', tool: { ...review, result } }],
    });
    render(
      <LiveToolOutput
        tool={review}
        source={{ chatId: 'c1', messageId: 'm1' }}
        Card={GuardianReviewTool}
        agentKind="codex"
      />,
    );
    expect(screen.queryByText(/denied/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByRole('button', { name: 'Guardian review: denied' })).toBeTruthy();
    expect(screen.getByText('Deletes files')).toBeTruthy();
  });

  it('claims no outcome for an Antigravity command until its exit code is loaded', async () => {
    const command = { ...live, name: 'execute', input: { command_line: 'npm test' } };
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_completed', tool: { ...command, result: { exitCode: 1 } } }],
    });
    render(
      <LiveToolOutput
        tool={command}
        source={{ chatId: 'c1', messageId: 'm1' }}
        Card={ExecuteTool}
        agentKind="antigravity"
      />,
    );
    expect(screen.getByRole('button', { name: 'Command: npm test' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    expect(await screen.findByRole('button', { name: 'Failed (exit 1): npm test' })).toBeTruthy();
  });

  it('keeps a child card open in the expanded view across load and hide', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(agentCard(agent));
    const modal = await openModal();
    const child = await modal.findByRole('button', { name: 'Ran: ls' });
    fireEvent.click(child);

    fireEvent.click(modal.getByRole('button', { name: 'Load output' }));
    expect(await modal.findByText('a.txt')).toBeTruthy();
    fireEvent.click(modal.getByRole('button', { name: 'Hide' }));
    expect(modal.getByRole('button', { name: 'Ran: ls' })).toBe(child);
    expect(child.getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps an expanded view opened during the load open', async () => {
    let finishLoad: (render: typeof savedAgents) => void = () => {};
    vi.spyOn(chatService, 'getMessageRender').mockReturnValue(
      new Promise((resolve) => (finishLoad = resolve)),
    );
    render(agentCard(agent));
    fireEvent.click(screen.getByRole('button', { name: 'Load output' }));
    const modal = await openModal();

    await act(async () => finishLoad(savedAgents));
    expect(screen.getByRole('button', { name: 'Hide' })).toBeTruthy();
    fireEvent.click(modal.getByRole('button', { name: 'Ran: ls' }));
    expect(modal.getByText('a.txt')).toBeTruthy();
  });

  it('leaves untouched child cards collapsed in the expanded view after a load', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(agentCard(agent));
    const modal = await openModal();

    fireEvent.click(modal.getByRole('button', { name: 'Load output' }));
    await modal.findByRole('button', { name: 'Hide' });
    const child = modal.getByRole('button', { name: 'Ran: ls' });
    expect(child.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps a hand-collapsed card collapsed when output opens cards around it', () => {
    const card = (expanded: boolean) => (
      <ToolCardExpandedContext value={expanded}>
        <BashTool tool={live} />
      </ToolCardExpandedContext>
    );
    const { rerender } = render(card(false));
    const trigger = screen.getByRole('button', { name: 'Ran: ls' });
    fireEvent.click(trigger);
    fireEvent.click(trigger);

    rerender(card(true));
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens a card by itself when its image arrives', () => {
    const image = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' };
    const screenshot = { ...live, name: 'mcp__browser__shot', status: 'started' as const };
    const { rerender } = render(<MCPTool tool={screenshot} />);
    const card = screen.getByRole('button', { name: /browser/ });
    expect(card.getAttribute('aria-expanded')).toBe('false');

    rerender(<MCPTool tool={{ ...screenshot, status: 'completed', result: [image] }} />);
    expect(card.getAttribute('aria-expanded')).toBe('true');
  });
});
