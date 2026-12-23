// @vitest-environment jsdom

import { useContext } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PendingToolOutputContext } from '@/components/chat/tools/common/ToolCard/PendingToolOutputContext';
import { SegmentView } from './SegmentView';
import type { AgentKind } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';

vi.mock('@/components/chat/tools/registry', async (importOriginal) => {
  const registry = await importOriginal<typeof import('@/components/chat/tools/registry')>();
  return {
    getToolComponent: (name: string, agentKind?: AgentKind) => {
      const { inputOnly, resultOnFailure } = registry.getToolComponent(name, agentKind);
      return Object.assign(
        () => useContext(PendingToolOutputContext) && <button>Pending output</button>,
        { inputOnly, resultOnFailure },
      );
    },
  };
});

function renderText(mentions?: 'all') {
  render(
    <SegmentView
      segment={{ kind: 'text', id: 'text-0', text: 'see /tmp/x/spec.md' }}
      isActiveThinking={false}
      isActiveText={false}
      isLastBotMessage={false}
      mentions={mentions}
    />,
  );
}

function renderLiveTool(over: Partial<ToolAggregate>, agentKind: AgentKind = 'claude') {
  const tool = { id: 't1', name: 'Bash', title: 'ls', status: 'completed', children: [], ...over };
  render(
    <SegmentView
      segment={{ kind: 'tool', id: 'tool-t1', tool: tool as ToolAggregate }}
      agentKind={agentKind}
      liveToolOutput={{ chatId: 'c1', messageId: 'm1' }}
      isActiveThinking={false}
      isActiveText={false}
      isLastBotMessage={false}
    />,
  );
  return screen.queryByRole('button', { name: 'Pending output' });
}

afterEach(() => {
  cleanup();
});

describe('SegmentView text', () => {
  it('links file paths in agent text only', () => {
    renderText();
    expect(screen.getByRole('button', { name: '/tmp/x/spec.md' })).toBeTruthy();
    cleanup();
    renderText('all');
    expect(screen.queryByRole('button', { name: '/tmp/x/spec.md' })).toBeNull();
  });
});

describe('SegmentView tool in a live turn', () => {
  const child: ToolAggregate = {
    id: 'c1',
    name: 'Read',
    title: 'Read',
    status: 'completed',
    children: [],
  };

  it.each<[string, Partial<ToolAggregate>]>([
    ['a completed tool', {}],
    ['a failed tool with no error', { status: 'failed' }],
    ['a running tool with such a child', { status: 'started', children: [child] }],
  ])('offers to load the output of %s', (_, over) => {
    expect(renderLiveTool(over)).toBeTruthy();
  });

  it.each<[string, Partial<ToolAggregate>]>([
    ['a running tool', { status: 'started' }],
    ['a failed tool with its error', { status: 'failed', error: 'boom' }],
    ['a tool with a result', { result: 'out' }],
    ['a tool with images', { images: [{ mime_type: 'image/png', data: 'iVBORw0KGgo=' }] }],
    ['render_ui', { name: 'mcp__agentrove__render_ui', input: { html: '<p>hi</p>' } }],
  ])('offers nothing for %s', (_, over) => {
    expect(renderLiveTool(over)).toBeNull();
  });

  it.each([
    ['edit', true],
    ['execute', false],
  ])('offers output of a failed Codex %s that has its error: %s', (name, offered) => {
    const button = renderLiveTool({ name, status: 'failed', error: 'boom' }, 'codex');
    expect(button !== null).toBe(offered);
  });

  it.each<[AgentKind, string, boolean]>([
    ['claude', 'Edit', false],
    ['claude', 'Write', false],
    ['claude', 'Read', true],
    ['opencode', 'edit', false],
    ['opencode', 'write', false],
    ['codex', 'edit', true],
  ])(
    'offers output of a completed %s %s only when its card shows it: %s',
    (kind, name, offered) => {
      expect(renderLiveTool({ name }, kind) !== null).toBe(offered);
    },
  );
});
