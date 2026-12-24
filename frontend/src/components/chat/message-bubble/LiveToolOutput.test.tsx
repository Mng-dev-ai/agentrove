// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentTool } from '@/components/chat/tools/claude/AgentTool';
import { ExecuteTool } from '@/components/chat/tools/antigravity/ExecuteTool';
import { BashTool } from '@/components/chat/tools/claude/BashTool';
import { GlobTool } from '@/components/chat/tools/claude/GlobTool';
import { MCPTool } from '@/components/chat/tools/claude/MCPTool';
import { EditTool } from '@/components/chat/tools/codex/EditTool';
import { ReadTool as CodexReadTool } from '@/components/chat/tools/codex/ReadTool';
import { OtherTool } from '@/components/chat/tools/codex/OtherTool';
import { GuardianReviewTool } from '@/components/chat/tools/codex/GuardianReviewTool';
import { ToolCard } from '@/components/chat/tools/common/ToolCard/ToolCard';
import { AgentToolsContext } from '@/contexts/AgentToolsContext';
import { chatService } from '@/services/chatService';
import type { AssistantStreamEvent } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';
import type { ToolComponent } from '@/types/ui.types';
import { LiveToolOutput } from './LiveToolOutput';

const live: ToolAggregate = {
  id: 't1',
  name: 'Bash',
  title: 'ls',
  status: 'completed',
  input: { command: 'ls' },
  children: [],
};

const savedLive = {
  events: [{ type: 'tool_completed' as const, tool: { ...live, result: 'a.txt' } }],
};
// Collapsed it shows nothing but its title, so only the missing output gives it a chevron.
const glob: ToolAggregate = { ...live, name: 'Glob', input: { pattern: '*.md' } };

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

const card = (tool: ToolAggregate, Card: ToolComponent = BashTool) => (
  <LiveToolOutput tool={tool} source={{ chatId: 'c1', messageId: 'm1' }} Card={Card} />
);

const trigger = (name: string | RegExp = 'Ran: ls') => screen.getByRole('button', { name });

const chevron = (row: Element) => row.querySelector('.lucide-chevron-right');

const details = (row: HTMLElement) => {
  const area = row.closest('.tool-card')!.children[1];
  expect(area).toBeTruthy();
  return within(area as HTMLElement);
};

const OpenCard: ToolComponent = ({ tool }) => (
  <ToolCard icon={null} status={tool.status} title="Open card" defaultExpanded>
    {String(tool.result ?? 'input only')}
  </ToolCard>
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
  it('looks like a normal collapsed step and requests nothing until it is opened', () => {
    const fetchMock = stubRenderResponse(savedLive.events);
    const { container } = render(card(glob, GlobTool));

    const row = trigger('Found: *.md');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(chevron(row)).not.toBeNull();
    expect(container.textContent).toBe('Found: *.md');
    expect(screen.getAllByRole('button')).toEqual([row]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('offers nothing for a step without output in a finished turn', () => {
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedLive);
    render(<LiveToolOutput tool={glob} source={null} Card={GlobTool} />);

    const title = screen.getByText('Found: *.md');
    fireEvent.click(title);
    expect(screen.queryByRole('button')).toBeNull();
    expect(chevron(title.closest('.tool-card')!)).toBeNull();
    expect(getMessageRender).not.toHaveBeenCalled();
  });

  it('loads the output once, inside the opened row', async () => {
    let finishLoad: (render: typeof savedLive) => void = () => {};
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockReturnValue(new Promise((resolve) => (finishLoad = resolve)));
    render(card(live));
    const row = trigger();
    row.focus();

    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(details(row).getByRole('status').textContent).toBe('Loading…');

    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(row);

    await act(async () => finishLoad(savedLive));
    expect(details(row).getByText('a.txt')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();

    fireEvent.click(row);
    expect(screen.queryByText('a.txt')).toBeNull();
    fireEvent.click(row);
    expect(details(row).getByText('a.txt')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(row);
  });

  it('shows a failed load inside the opened row and recovers on Retry', async () => {
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(savedLive);
    render(card(live));
    const row = trigger();
    fireEvent.click(row);

    await screen.findByText("Couldn't load this step's output.");
    expect(details(row).getByText("Couldn't load this step's output.")).toBeTruthy();
    fireEvent.click(details(row).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(getMessageRender).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a failed load', () => Promise.reject(new Error('offline'))],
    ['no saved output', () => Promise.resolve({ events: [] })],
  ])('keeps focus on the row when Retry is pressed after %s', async (_, firstAnswer) => {
    let finishLoad: (render: typeof savedLive) => void = () => {};
    vi.spyOn(chatService, 'getMessageRender')
      .mockImplementationOnce(firstAnswer)
      .mockReturnValueOnce(new Promise((resolve) => (finishLoad = resolve)));
    render(card(live));
    const row = trigger();
    await act(async () => fireEvent.click(row));
    const retry = details(row).getByRole('button', { name: 'Retry' });
    retry.focus();

    fireEvent.click(retry);
    expect(details(row).getByRole('status').textContent).toBe('Loading…');
    expect(document.activeElement).toBe(row);
    await act(async () => finishLoad(savedLive));
    expect(details(row).getByText('a.txt')).toBeTruthy();
    expect(document.activeElement).toBe(row);
  });

  it('keeps an image step the user opened as a row that collapses', async () => {
    const images = [{ mime_type: 'image/png', data: 'iVBORw0KGgo=' }];
    const read: ToolAggregate = { ...live, name: 'read', input: { path: '/tmp/shot.png' } };
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_completed', tool: { ...read, images } }],
    });
    render(card(read, CodexReadTool));
    const row = trigger('Read shot.png');
    fireEvent.click(row);
    expect(await details(row).findByRole('img')).toBeTruthy();

    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('img')).toBeNull();
    fireEvent.click(row);
    expect(await details(row).findByRole('img')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);

    cleanup();
    render(<CodexReadTool tool={{ ...read, images }} />);
    expect(await screen.findByRole('img')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Read shot.png' })).toBeNull();
  });

  it('says inside the opened row that the loaded output is empty, without Retry', async () => {
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_completed', tool: { ...glob, result: '' } }],
    });
    render(card(glob, GlobTool));
    const row = trigger('Found: *.md');
    await act(async () => fireEvent.click(row));

    expect(details(row).getByRole('status').textContent).toBe('No saved output for this step.');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(getMessageRender).toHaveBeenCalledTimes(1);
  });

  it('shows no blank box for a Codex edit whose diff is empty', async () => {
    const edit: ToolAggregate = { ...live, name: 'edit', title: 'Editing files', input: null };
    const result = { diffs: [{ path: '/workspace/app.py', oldText: '', newText: '' }] };
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue({
      events: [{ type: 'tool_completed', tool: { ...edit, result } }],
    });
    render(card(edit, EditTool));
    const row = trigger('Edited files');
    await act(async () => fireEvent.click(row));
    expect(details(row).getByRole('status').textContent).toBe('No saved output for this step.');

    cleanup();
    render(<EditTool tool={{ ...edit, result }} />);
    expect(screen.getByText('Created app.py')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Created app.py' })).toBeNull();
  });

  it('loads again instead of showing an old failure when the row is re-opened', async () => {
    vi.spyOn(chatService, 'getMessageRender')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(savedLive);
    render(card(live));
    const row = trigger();
    fireEvent.click(row);
    await screen.findByText("Couldn't load this step's output.");

    fireEvent.click(row);
    expect(screen.queryByText("Couldn't load this step's output.")).toBeNull();
    fireEvent.click(row);
    expect(details(row).getByRole('status').textContent).toBe('Loading…');
    expect(await screen.findByText('a.txt')).toBeTruthy();
  });

  it('says inside the opened row that a step has no saved output', async () => {
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockResolvedValue({ events: [] });
    render(card(live));
    const row = trigger();
    await act(async () => fireEvent.click(row));
    expect(details(row).getByText('No saved output for this step.')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);

    await act(async () => fireEvent.click(details(row).getByRole('button', { name: 'Retry' })));
    expect(getMessageRender).toHaveBeenCalledTimes(2);

    fireEvent.click(row);
    await act(async () => fireEvent.click(row));
    expect(getMessageRender).toHaveBeenCalledTimes(3);
    expect(details(row).getByText('No saved output for this step.')).toBeTruthy();
  });

  it('offers no output on a Codex collaboration card, which shows only its input', () => {
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockResolvedValue({ events: [] });
    const collab: ToolAggregate = {
      ...live,
      name: 'other',
      title: 'spawn_agent',
      input: { prompt: 'Review the diff', senderThreadId: 's1' },
    };
    render(card(collab, OtherTool));
    const row = trigger('spawn_agent');
    fireEvent.click(row);

    expect(row.closest('.tool-card')!.children[1].textContent).toBe('Review the diff');
    expect(getMessageRender).not.toHaveBeenCalled();
  });

  it('loads once when a row the user opened turns out to lack its output', async () => {
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedLive);
    const { rerender } = render(card({ ...live, status: 'started' }));
    fireEvent.click(trigger('Running: ls'));
    expect(getMessageRender).not.toHaveBeenCalled();

    rerender(card(live));
    expect(details(trigger()).getByRole('status').textContent).toBe('Loading…');
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);
  });

  it('requests nothing when a card that opened by itself turns out to lack its output', () => {
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedLive);
    const { rerender } = render(card({ ...live, status: 'started' }, OpenCard));
    rerender(card(live, OpenCard));

    expect(trigger('Open card').getAttribute('aria-expanded')).toBe('true');
    expect(getMessageRender).not.toHaveBeenCalled();
  });

  it('loads once when an open expanded view turns out to lack its output', async () => {
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockResolvedValue(savedAgents);
    const running: ToolAggregate = {
      ...agent,
      children: [{ ...live, parentId: 'a1', status: 'started' }],
    };
    const { rerender } = render(agentCard(running));
    const modal = await openModal();
    expect(getMessageRender).not.toHaveBeenCalled();

    await act(async () => rerender(agentCard(agent)));
    fireEvent.click(modal.getByRole('button', { name: 'Ran: ls' }));
    expect(modal.getByText('a.txt')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);
  });

  it('requests nothing for a card that starts open until it is re-opened', async () => {
    const getMessageRender = vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedLive);
    render(card(live, OpenCard));
    const row = trigger('Open card');
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('input only')).toBeTruthy();
    fireEvent.click(row);
    expect(getMessageRender).not.toHaveBeenCalled();

    fireEvent.click(row);
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);
  });

  it('fills the steps of a sub-agent with one request from its own row', async () => {
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(savedAgents);
    render(agentCard(agent));
    const row = trigger(/Running agent/);
    fireEvent.click(row);
    await screen.findByText("Couldn't load this step's output.");
    fireEvent.click(trigger(/Tools used/));

    fireEvent.click(await screen.findByRole('button', { name: 'Ran: ls' }));
    expect(getMessageRender).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('status')).toHaveLength(1);

    fireEvent.click(trigger('Retry'));
    expect(await screen.findByText('a.txt')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(2);
    expect(getMessageRender.mock.lastCall!.slice(0, 3)).toEqual(['c1', 'm1', 'a1']);
  });

  it('loads again on re-open only for a step that finished after the last load', async () => {
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockResolvedValue(savedAgents);
    const { rerender } = render(agentCard(agent));
    const row = trigger(/Running agent/);
    const reopen = async () => {
      fireEvent.click(row);
      await act(async () => fireEvent.click(row));
    };
    await act(async () => fireEvent.click(row));
    await reopen();
    expect(getMessageRender).toHaveBeenCalledTimes(1);

    rerender(
      agentCard({ ...agent, children: [...agent.children, { ...live, id: 't2', parentId: 'a1' }] }),
    );
    expect(getMessageRender).toHaveBeenCalledTimes(1);
    await reopen();
    expect(getMessageRender).toHaveBeenCalledTimes(2);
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

    fireEvent.click(trigger());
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

    fireEvent.click(trigger());
    expect(await screen.findByText('a.txt')).toBeTruthy();
  });

  it('loads the output of the sub-agent selected in the expanded view', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(agentCard(agent));
    const modal = await openModal();

    fireEvent.click(modal.getByRole('button', { name: /second/ }));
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

    expect(await modal.findByText('nested answer')).toBeTruthy();
  });

  it('keeps the other sub-agents in the expanded view of a loaded card', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    render(agentCard(agent));
    await act(async () => fireEvent.click(trigger(/Running agent/)));
    const modal = await openModal();

    fireEvent.click(await modal.findByRole('button', { name: 'Ran: ls' }));
    expect(modal.getByText('a.txt')).toBeTruthy();
    expect(modal.getByRole('button', { name: /second/ })).toBeTruthy();
  });

  it('follows the live status of a running tool after its output is loaded', async () => {
    vi.spyOn(chatService, 'getMessageRender').mockResolvedValue(savedAgents);
    const { rerender } = render(agentCard(agent));
    await act(async () => fireEvent.click(trigger(/Running agent \(first\)/)));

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

    fireEvent.click(trigger('Failed to edit files'));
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

    fireEvent.click(trigger('Guardian review'));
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

    fireEvent.click(trigger('Command: npm test'));
    expect(await screen.findByRole('button', { name: 'Failed (exit 1): npm test' })).toBeTruthy();
  });

  it('keeps a child card open in the expanded view across the load', async () => {
    let finishLoad: (render: typeof savedAgents) => void = () => {};
    const getMessageRender = vi
      .spyOn(chatService, 'getMessageRender')
      .mockReturnValue(new Promise((resolve) => (finishLoad = resolve)));
    render(agentCard(agent));
    const modal = await openModal();
    const child = await modal.findByRole('button', { name: 'Ran: ls' });
    expect(child.getAttribute('aria-expanded')).toBe('false');
    expect(modal.getByRole('status').textContent).toBe('Loading…');
    fireEvent.click(child);
    expect(modal.getAllByRole('status')).toHaveLength(1);
    expect(getMessageRender).toHaveBeenCalledTimes(1);

    await act(async () => finishLoad(savedAgents));
    expect(modal.getByText('a.txt')).toBeTruthy();
    expect(modal.queryByRole('status')).toBeNull();
    expect(modal.getByRole('button', { name: 'Ran: ls' })).toBe(child);
  });

  it('keeps an expanded view opened during the load open', async () => {
    let finishLoad: (render: typeof savedAgents) => void = () => {};
    vi.spyOn(chatService, 'getMessageRender').mockReturnValueOnce(
      new Promise((resolve) => (finishLoad = resolve)),
    );
    render(agentCard(agent));
    fireEvent.click(trigger(/Running agent/));
    vi.mocked(chatService.getMessageRender).mockReturnValue(new Promise(() => {}));
    const modal = await openModal();

    await act(async () => finishLoad(savedAgents));
    fireEvent.click(modal.getByRole('button', { name: 'Ran: ls' }));
    expect(modal.getByText('a.txt')).toBeTruthy();
    expect(modal.queryByRole('status')).toBeNull();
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
