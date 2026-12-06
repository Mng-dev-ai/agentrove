// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MessageRenderer } from './MessageRenderer';
import { chatService } from '@/services/chatService';
import type { AssistantStreamEvent } from '@/types/chat.types';
import type { ToolEventPayload } from '@/types/tools.types';

// SegmentView pulls in markdown, the tool registry and the smooth-text
// animation; a stub exposes the per-segment active flags MessageRenderer sets.
vi.mock('./SegmentView', () => ({
  SegmentView: ({
    segment,
    isActiveThinking,
    isActiveText,
  }: {
    segment: { id: string; kind: string; text?: string; tool?: { result?: unknown } };
    isActiveThinking: boolean;
    isActiveText: boolean;
  }) => (
    <div
      data-testid="segment"
      data-id={segment.id}
      data-kind={segment.kind}
      data-active-thinking={String(isActiveThinking)}
      data-active-text={String(isActiveText)}
    >
      {segment.text ?? String(segment.tool?.result ?? '')}
    </div>
  ),
}));

vi.mock('@/services/chatService', () => ({
  chatService: { getMessageRender: vi.fn() },
}));

const tool = (over: Partial<ToolEventPayload> & { id: string }): ToolEventPayload => ({
  name: 'Bash',
  title: 'run',
  status: 'started',
  ...over,
});

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    {children}
  </QueryClientProvider>
);

const steered = (withResults: boolean): AssistantStreamEvent[] => [
  {
    type: 'tool_completed',
    tool: tool({ id: 't1', status: 'completed', ...(withResults && { result: 'out1' }) }),
  },
  { type: 'user_steering', queued_message_id: 's1', text: 'also check the docs', attachments: [] },
  {
    type: 'tool_completed',
    tool: tool({ id: 't2', status: 'completed', ...(withResults && { result: 'out2' }) }),
  },
  { type: 'assistant_text', text: 'the answer' },
];

function renderedOrder() {
  return screen.getAllByTestId('segment').map((el) => el.getAttribute('data-id'));
}

describe('MessageRenderer streaming wiring', () => {
  it('marks only the trailing text segment active while its text streams in', () => {
    const events: AssistantStreamEvent[] = [
      { type: 'assistant_text', text: 'first' },
      { type: 'tool_started', tool: tool({ id: 't1' }) },
      { type: 'assistant_text', text: 'live tail' },
    ];
    render(<MessageRenderer events={events} isStreaming />, { wrapper });

    const segments = screen.getAllByTestId('segment');
    const byId = Object.fromEntries(segments.map((el) => [el.getAttribute('data-id'), el]));
    expect(byId['text-1'].getAttribute('data-active-text')).toBe('true');
    expect(byId['text-0'].getAttribute('data-active-text')).toBe('false');
    expect(byId['tool-t1'].getAttribute('data-active-thinking')).toBe('false');
  });

  it('marks the trailing thinking segment active while thinking streams', () => {
    render(
      <MessageRenderer
        events={[{ type: 'assistant_thinking', thinking: 'pondering' }]}
        isStreaming
      />,
      { wrapper },
    );
    const segment = screen.getByTestId('segment');
    expect(segment.getAttribute('data-kind')).toBe('thinking');
    expect(segment.getAttribute('data-active-thinking')).toBe('true');
  });

  it('never marks a segment active once the turn is no longer streaming', () => {
    const events: AssistantStreamEvent[] = [
      { type: 'assistant_text', text: 'partial' },
      { type: 'assistant_thinking', thinking: 'cut off mid-thought' },
    ];
    render(<MessageRenderer events={events} isStreaming={false} />, { wrapper });
    expect(renderedOrder()).toEqual(['text-0', 'thinking-0']);
    for (const el of screen.getAllByTestId('segment')) {
      expect(el.getAttribute('data-active-thinking')).toBe('false');
      expect(el.getAttribute('data-active-text')).toBe('false');
    }
  });

  it('collapses the completed work trace behind the Worked toggle and leads with the answer', () => {
    const events: AssistantStreamEvent[] = [
      { type: 'assistant_thinking', thinking: 'plan' },
      { type: 'tool_started', tool: tool({ id: 't1' }) },
      { type: 'tool_completed', tool: tool({ id: 't1', status: 'completed' }) },
      { type: 'assistant_text', text: 'the answer' },
    ];
    render(<MessageRenderer events={events} isStreaming={false} durationMs={65_000} />, {
      wrapper,
    });

    expect(renderedOrder()).toEqual(['text-0']);

    fireEvent.click(screen.getByRole('button', { name: /^Worked for/ }));
    expect(renderedOrder()).toEqual(['thinking-0', 'tool-t1', 'text-0']);
  });

  it('keeps live segments flat while streaming', () => {
    const events: AssistantStreamEvent[] = [
      { type: 'assistant_thinking', thinking: 'plan' },
      { type: 'tool_started', tool: tool({ id: 't1' }) },
      { type: 'assistant_text', text: 'streaming answer' },
    ];
    render(<MessageRenderer events={events} isStreaming />, { wrapper });
    expect(screen.queryByRole('button', { name: /^Worked/ })).toBeNull();
    expect(renderedOrder()).toEqual(['thinking-0', 'tool-t1', 'text-0']);
  });

  it('loads omitted tool results on expand and recovers from a failed load via Retry', async () => {
    const getMessageRender = vi.mocked(chatService.getMessageRender);
    const slim: AssistantStreamEvent[] = [
      { type: 'tool_completed', tool: tool({ id: 't1', status: 'completed' }) },
      { type: 'assistant_text', text: 'the answer' },
    ];
    const full: AssistantStreamEvent[] = [
      { type: 'tool_completed', tool: tool({ id: 't1', status: 'completed', result: 'out' }) },
      { type: 'assistant_text', text: 'the answer' },
    ];
    getMessageRender
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce({ events: full });
    render(
      <MessageRenderer
        events={slim}
        isStreaming={false}
        omittedToolResults={{ chatId: 'c1', messageId: 'm1' }}
      />,
      { wrapper },
    );

    expect(renderedOrder()).toEqual(['text-0']);
    expect(getMessageRender).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Worked' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(renderedOrder()).toEqual(['text-0']);

    fireEvent.click(retry);
    await waitFor(() => expect(renderedOrder()).toEqual(['tool-t1', 'text-0']));
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(getMessageRender).toHaveBeenCalledTimes(2);
    expect(getMessageRender).toHaveBeenCalledWith('c1', 'm1');
  });

  it('keeps steering visible between collapsed rollups without fetching the full render', async () => {
    const getMessageRender = vi.mocked(chatService.getMessageRender);
    getMessageRender.mockReset();
    render(
      <MessageRenderer
        events={steered(false)}
        isCompleted
        durationMs={65_000}
        omittedToolResults={{ chatId: 'c1', messageId: 'm1' }}
      />,
      { wrapper },
    );
    await Promise.resolve();

    expect(screen.getByText('also check the docs')).toBeTruthy();
    expect(renderedOrder()).toEqual(['steering-s1', 'text-0']);
    expect(screen.getAllByRole('button', { name: /^Worked/ })).toHaveLength(2);
    expect(getMessageRender).not.toHaveBeenCalled();
  });

  it('loads the full render once when any rollup of a steered message expands', async () => {
    const getMessageRender = vi.mocked(chatService.getMessageRender);
    getMessageRender.mockReset().mockResolvedValue({ events: steered(true) });
    render(
      <MessageRenderer
        events={steered(false)}
        isCompleted
        durationMs={65_000}
        omittedToolResults={{ chatId: 'c1', messageId: 'm1' }}
      />,
      { wrapper },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Worked' }));
    expect(await screen.findByText('out2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Worked for/ }));
    expect(renderedOrder()).toEqual(['tool-t1', 'steering-s1', 'tool-t2', 'text-0']);
    expect(screen.getByText('out1')).toBeTruthy();
    expect(getMessageRender).toHaveBeenCalledTimes(1);
  });

  it('places a steering bubble before the work it prompted after the last text', () => {
    const events: AssistantStreamEvent[] = [
      { type: 'tool_completed', tool: tool({ id: 'A', status: 'completed' }) },
      { type: 'assistant_text', text: 'the answer' },
      { type: 'user_steering', queued_message_id: 'S', text: 'one more thing', attachments: [] },
      { type: 'tool_completed', tool: tool({ id: 'B', status: 'completed' }) },
    ];
    const { container } = render(
      <MessageRenderer events={events} isCompleted durationMs={65_000} />,
      { wrapper },
    );

    const order = Array.from(
      container.querySelectorAll('button, [data-testid="segment"]'),
      (el) => el.getAttribute('data-id') ?? el.textContent,
    );
    expect(order).toEqual(['Worked for 1m 5s', 'steering-S', 'Worked', 'text-0']);
  });

  it('keeps render_ui emitted before a steering bubble above it', () => {
    const renderUi = (id: string): AssistantStreamEvent => ({
      type: 'tool_completed',
      tool: tool({ id, name: 'mcp__agentrove__render_ui', status: 'completed' }),
    });
    const events: AssistantStreamEvent[] = [
      { type: 'assistant_text', text: 'the answer' },
      renderUi('R'),
      { type: 'user_steering', queued_message_id: 'S', text: 'one more thing', attachments: [] },
      { type: 'tool_completed', tool: tool({ id: 'B', status: 'completed' }) },
    ];
    const order = (container: HTMLElement) =>
      Array.from(
        container.querySelectorAll('button, [data-testid="segment"]'),
        (el) => el.getAttribute('data-id') ?? el.textContent,
      );

    const steered = render(<MessageRenderer events={events} isCompleted durationMs={65_000} />, {
      wrapper,
    });
    expect(order(steered.container)).toEqual([
      'tool-R',
      'steering-S',
      'Worked for 1m 5s',
      'text-0',
    ]);
    steered.unmount();

    const unsteered = render(
      <MessageRenderer events={[events[0], events[1], events[3]]} isCompleted />,
      { wrapper },
    );
    expect(order(unsteered.container)).toEqual(['Worked', 'text-0', 'tool-R']);
  });
});
