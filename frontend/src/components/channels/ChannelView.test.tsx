// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useEffect } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelView } from './ChannelView';
import { useChannelStore } from '@/store/channelStore';
import { useChannelTurnStore } from '@/store/channelTurnStore';
import { makeMessage } from '@/test/fixtures';
import type { Channel, ChannelEnvelope, ChannelMessage } from '@/types/channel.types';
import type { AssistantStreamEvent } from '@/types/chat.types';
import type { StreamEnvelope } from '@/types/stream.types';
import type { ToolEventPayload } from '@/types/tools.types';

const h = vi.hoisted(() => ({
  onEnvelopeData: vi.fn<(raw: string) => void>(),
  mounts: 0,
  getMessageActivity: vi.fn(),
}));

vi.mock('@/services/streamConnection', () => ({
  streamConnection: {
    configure: (handlers: { onEnvelopeData: (raw: string) => void }) => {
      h.onEnvelopeData.mockImplementation(handlers.onEnvelopeData);
    },
    requestReplay: vi.fn(),
  },
}));
vi.mock('@/services/channelService', () => ({
  channelService: { getMessageActivity: h.getMessageActivity },
}));
vi.mock('@/hooks/useChannelLive', () => ({
  useChannelLive: () => ({ hasNextPage: false, isFetchingNextPage: false, fetchNextPage: vi.fn() }),
}));
vi.mock('@/hooks/queries/useModelQueries', () => ({ useModelMap: () => new Map() }));
vi.mock('./ChannelComposer', () => ({ ChannelComposer: () => null }));
vi.mock('@/components/chat/chat-window/FindInChat', () => ({ FindInChat: () => null }));
vi.mock('@/components/chat/message-bubble/MessageRenderer', () => ({
  MessageRenderer: function MockRenderer({
    events,
    chatId,
  }: {
    events: AssistantStreamEvent[];
    chatId?: string;
  }) {
    useEffect(() => {
      h.mounts += 1;
    }, []);
    return (
      <div data-testid="renderer" data-chat={chatId}>
        {events.map((event) => event.type).join(' ')}
      </div>
    );
  },
}));

await import('@/services/streamService');

const CH = 'ch1';
const BASH: ToolEventPayload = { id: 't1', name: 'Bash', title: 'Bash', status: 'started' };
const member = (id: string, name: string) => ({
  id,
  chat_id: `chat-${id}`,
  model_id: 'model',
  display_name: name,
  persona: null,
  thinking_mode: null,
  permission_mode: 'default' as const,
});
const ADA = member('m1', 'Ada');
const BOB = member('m2', 'Bob');
const CHANNEL: Channel = {
  id: CH,
  workspace_id: 'w1',
  name: 'team',
  worktree: false,
  branch: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  members: [ADA, BOB],
  anchor_chat_id: ADA.chat_id,
  activity: {
    epoch: 'e1',
    version: 0,
    member_ids: [],
    waiting_member_ids: [],
    retrying_member_ids: [],
  },
};

let activityVersion = 0;
let streamSeq = 0;

const deliver = (envelope: StreamEnvelope | ChannelEnvelope) =>
  act(() => {
    h.onEnvelopeData(JSON.stringify(envelope));
    vi.advanceTimersByTime(150);
  });

const memberEnvelope = (
  memberChat: string,
  messageId: string,
  kind: 'stream_started' | 'tool_started' | 'complete',
) =>
  ({
    chatId: memberChat,
    messageId,
    streamId: 's',
    seq: ++streamSeq,
    kind,
    payload:
      kind === 'stream_started'
        ? { status: 'started', message_id: messageId }
        : kind === 'tool_started'
          ? { tool: BASH }
          : { status: 'completed', duration_ms: 1000 },
  }) as StreamEnvelope;

const activity = (memberIds: string[]): ChannelEnvelope => ({
  channelId: CH,
  kind: 'channel_member_activity',
  payload: {
    epoch: 'e1',
    version: ++activityVersion,
    member_ids: memberIds,
    waiting_member_ids: [],
    retrying_member_ids: [],
  },
});

const agentRow = (overrides: Partial<ChannelMessage>): ChannelMessage => ({
  id: 'r1',
  channel_id: CH,
  seq: 2,
  version: 1,
  author_type: 'agent',
  member_id: ADA.id,
  source_message_id: 'a1',
  content: 'Hello',
  status: 'streaming',
  audience: null,
  attachments: [],
  tool_call_count: 1,
  has_render_ui: false,
  duration_ms: null,
  created_at: '2026-01-01T00:01:00Z',
  ...overrides,
});

const row = (overrides: Partial<ChannelMessage>): ChannelEnvelope => ({
  channelId: CH,
  kind: 'channel_message',
  payload: { message: agentRow(overrides) },
});

const userRow: ChannelMessage = {
  id: 'u1',
  channel_id: CH,
  seq: 1,
  version: 1,
  author_type: 'user',
  member_id: null,
  content: 'Go',
  status: 'completed',
  audience: null,
  attachments: [],
  tool_call_count: 0,
  duration_ms: null,
  created_at: '2026-01-01T00:00:00Z',
};

const renderers = () => screen.queryAllByTestId('renderer');
const startTool = (memberChat: string, messageId: string) => {
  deliver(memberEnvelope(memberChat, messageId, 'stream_started'));
  deliver(memberEnvelope(memberChat, messageId, 'tool_started'));
};

function renderView() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ChannelView channel={CHANNEL} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('ChannelView live member turns', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    h.mounts = 0;
    h.getMessageActivity.mockResolvedValue(
      makeMessage('a1', {
        chat_id: ADA.chat_id,
        stream_status: 'completed',
        content_render: { events: [{ type: 'tool_started', tool: BASH }] },
      }),
    );
    useChannelStore.getState().holdChannel(CH);
    useChannelStore.getState().syncMessages(CH, [userRow]);
    useChannelTurnStore.getState().register(CH, CHANNEL.members);
  });
  afterEach(() => {
    useChannelTurnStore.getState().unregister(CH);
    useChannelStore.setState({ channels: {}, activity: {} });
    h.getMessageActivity.mockReset();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows no item until the turn has a trace event, then moves the member out of the status row', () => {
    renderView();
    deliver(activity([ADA.id]));
    deliver(memberEnvelope(ADA.chat_id, 'a1', 'stream_started'));

    expect(screen.queryByText('Ada')).toBeNull();
    expect(screen.getByText(/Ada is thinking/)).toBeTruthy();

    deliver(memberEnvelope(ADA.chat_id, 'a1', 'tool_started'));
    expect(screen.getByText('Ada')).toBeTruthy();
    expect(screen.queryByText(/Ada is thinking/)).toBeNull();
  });

  it('carries one open live item from card to row to finished rollup', () => {
    renderView();
    deliver(activity([ADA.id]));
    startTool(ADA.chat_id, 'a1');

    expect(renderers()).toHaveLength(1);
    expect(renderers()[0].textContent).toBe('tool_started');

    deliver(row({}));
    expect(renderers()).toHaveLength(1);
    expect(h.mounts).toBe(1);
    expect(document.querySelector('[data-message-id="r1"]')).toBeTruthy();

    deliver(row({ version: 2, content: '' }));
    expect(document.querySelector('[data-message-id="r1"]')).toBeTruthy();
    expect(renderers()).toHaveLength(1);

    deliver(memberEnvelope(ADA.chat_id, 'a1', 'complete'));
    expect(renderers()).toHaveLength(1);

    deliver(row({ version: 3, content: 'Done', status: 'completed', duration_ms: 1000 }));
    expect(useChannelTurnStore.getState().turns[ADA.chat_id]).toBeUndefined();
    expect(renderers()).toHaveLength(0);
    expect(h.getMessageActivity).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Worked/ }));
    expect(h.getMessageActivity).toHaveBeenCalledTimes(1);
  });

  it('shows a streaming row in arrival order with its text once, then the post once it settles', () => {
    const post = 'Now the old design commits.';
    const live = (kind: 'assistant_text' | 'assistant_thinking', payload: object) =>
      ({ ...memberEnvelope(ADA.chat_id, 'a1', 'tool_started'), kind, payload }) as StreamEnvelope;
    renderView();
    deliver(activity([ADA.id]));
    deliver(memberEnvelope(ADA.chat_id, 'a1', 'stream_started'));
    deliver(live('assistant_text', { text: post }));
    deliver(row({ content: post }));
    deliver(memberEnvelope(ADA.chat_id, 'a1', 'tool_started'));
    deliver(live('assistant_thinking', { thinking: 'Checking' }));

    expect(renderers()).toHaveLength(1);
    expect(renderers()[0].textContent).toBe('assistant_text tool_started assistant_thinking');
    expect(screen.queryByText(post)).toBeNull();

    deliver(memberEnvelope(ADA.chat_id, 'a1', 'complete'));
    deliver(row({ version: 2, content: post, status: 'completed', duration_ms: 1000 }));
    expect(screen.getByText(post)).toBeTruthy();
  });

  it('leaves a withheld post out of a live row whose content is blank', () => {
    const live = (text: string) =>
      ({
        ...memberEnvelope(ADA.chat_id, 'a1', 'tool_started'),
        kind: 'assistant_text',
        payload: { text },
      }) as StreamEnvelope;
    renderView();
    deliver(activity([ADA.id]));
    deliver(memberEnvelope(ADA.chat_id, 'a1', 'stream_started'));
    deliver(live('Checking the build.'));
    deliver(row({ content: 'Checking the build.' }));
    deliver(memberEnvelope(ADA.chat_id, 'a1', 'tool_started'));
    deliver(live('PASS'));
    deliver(row({ version: 2, content: '' }));

    expect(renderers()).toHaveLength(1);
    expect(renderers()[0].textContent).toBe('assistant_text tool_started');
  });

  it('removes the card of a member that passed', () => {
    renderView();
    deliver(activity([BOB.id]));
    startTool(BOB.chat_id, 'b1');
    expect(renderers()).toHaveLength(1);

    deliver(activity([]));
    expect(renderers()).toHaveLength(0);
    expect(document.querySelectorAll('[data-message-id]')).toHaveLength(1);
  });

  it('places a posted row before a card that started earlier', () => {
    renderView();
    deliver(activity([ADA.id, BOB.id]));
    startTool(ADA.chat_id, 'a1');
    startTool(BOB.chat_id, 'b1');
    expect(renderers().map((node) => node.dataset.chat)).toEqual([ADA.chat_id, BOB.chat_id]);

    deliver(row({ id: 'r2', member_id: BOB.id, source_message_id: 'b1' }));
    expect(renderers().map((node) => node.dataset.chat)).toEqual([BOB.chat_id, ADA.chat_id]);
  });

  it.each([
    { name: 'thinking only', flags: { has_thinking: true }, rollups: 1 },
    { name: 'no trace', flags: { has_thinking: false, has_render_ui: false }, rollups: 0 },
  ])('gives a finished row with $name the matching rollup', ({ flags, rollups }) => {
    useChannelStore
      .getState()
      .mergeMessages(CH, [
        agentRow({ status: 'completed', content: 'Done', tool_call_count: 0, ...flags }),
      ]);
    renderView();

    expect(screen.queryAllByRole('button', { name: /Worked/ })).toHaveLength(rollups);
    expect(h.getMessageActivity).not.toHaveBeenCalled();
  });
});
