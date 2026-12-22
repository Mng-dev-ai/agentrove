// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SegmentView } from './SegmentView';
import type { ToolAggregate } from '@/types/tools.types';

vi.mock('@/components/chat/tools/registry', () => ({ getToolComponent: () => () => null }));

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

function renderLiveTool(over: Partial<ToolAggregate>) {
  const tool = { id: 't1', name: 'Bash', title: 'ls', status: 'completed', children: [], ...over };
  render(
    <SegmentView
      segment={{ kind: 'tool', id: 'tool-t1', tool: tool as ToolAggregate }}
      liveToolOutput={{ chatId: 'c1', messageId: 'm1' }}
      isActiveThinking={false}
      isActiveText={false}
      isLastBotMessage={false}
    />,
  );
  return screen.queryByRole('button', { name: 'Load output' });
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
});
