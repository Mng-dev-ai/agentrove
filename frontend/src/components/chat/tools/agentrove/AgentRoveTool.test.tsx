// @vitest-environment jsdom

import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ToolAggregate } from '@/types/tools.types';
import { AgentRoveTool } from './AgentRoveTool';

function renderTool(over: Partial<ToolAggregate>) {
  const tool: ToolAggregate = {
    id: 'tool-1',
    name: 'mcp__agentrove__get_current_chat',
    title: 'agentrove',
    status: 'started',
    children: [],
    ...over,
  };
  render(
    <MemoryRouter>
      <AgentRoveTool tool={tool} />
    </MemoryRouter>,
  );
}

afterEach(cleanup);

describe('AgentRoveTool', () => {
  it('expands a pending tool without a descriptor to show its input', () => {
    renderTool({
      name: 'mcp__agentrove__browser_navigate',
      input: { url: 'https://example.com/docs' },
    });

    fireEvent.click(screen.getByRole('button', { expanded: false }));

    expect(screen.getByText('url')).toBeTruthy();
    expect(screen.getByText('https://example.com/docs')).toBeTruthy();
  });

  it('shows described and undescribed inputs of a described tool', () => {
    renderTool({
      name: 'mcp__agentrove__send_message',
      status: 'completed',
      input: {
        model_id: 'claude-opus',
        prompt: 'Fix the flaky test',
        base_branch: 'release/1.2',
        worktree: true,
      },
    });

    fireEvent.click(screen.getByRole('button', { expanded: false }));

    expect(screen.getByText('claude-opus · worktree')).toBeTruthy();
    expect(screen.getByText('Fix the flaky test')).toBeTruthy();
    expect(screen.getByText('base_branch')).toBeTruthy();
    expect(screen.getByText('release/1.2')).toBeTruthy();
    expect(screen.getByText('true')).toBeTruthy();
  });
});
