import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChannelStore } from './channelStore';
import { useChannelTurnStore } from './channelTurnStore';
import { makeMessage } from '@/test/fixtures';
import type { ChannelMember, ChannelMessage } from '@/types/channel.types';
import type { StreamEnvelope } from '@/types/stream.types';

const CH = 'ch1';
const CHAT = 'member-chat';
const MEMBER: ChannelMember = {
  id: 'm1',
  chat_id: CHAT,
  model_id: 'model',
  display_name: 'Ada',
  persona: null,
  thinking_mode: null,
  permission_mode: 'default',
};

const store = () => useChannelTurnStore.getState();
const turn = () => store().turns[CHAT];

const started = (messageId: string, seq: number, chatId = CHAT) =>
  ({
    chatId,
    messageId,
    streamId: 's',
    seq,
    kind: 'stream_started',
    payload: { status: 'started', message_id: messageId },
  }) satisfies StreamEnvelope;

const text = (messageId: string, seq: number, value: string, chatId = CHAT) =>
  ({
    chatId,
    messageId,
    streamId: 's',
    seq,
    kind: 'assistant_text',
    payload: { text: value },
  }) satisfies StreamEnvelope;

const complete = (messageId: string, seq: number) =>
  ({
    chatId: CHAT,
    messageId,
    streamId: 's',
    seq,
    kind: 'complete',
    payload: { status: 'completed', duration_ms: 10 },
  }) satisfies StreamEnvelope;

const inProgress = (id: string, lastSeq: number, seedText: string) =>
  makeMessage(id, {
    chat_id: CHAT,
    last_seq: lastSeq,
    content_render: { events: [{ type: 'assistant_text', text: seedText }] },
  });

const acceptActivity = (version: number, memberIds: string[]) =>
  useChannelStore.getState().syncActivity(CH, {
    epoch: 'e1',
    version,
    member_ids: memberIds,
    waiting_member_ids: [],
    retrying_member_ids: [],
  });

const finishedRow = (sourceMessageId: string): ChannelMessage => ({
  id: 'r1',
  channel_id: CH,
  seq: 2,
  version: 2,
  author_type: 'agent',
  member_id: MEMBER.id,
  source_message_id: sourceMessageId,
  content: 'Done',
  status: 'completed',
  audience: null,
  attachments: [],
  tool_call_count: 0,
  duration_ms: null,
  created_at: '2026-01-01T00:00:00Z',
});

describe('channelTurnStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    store().register(CH, [MEMBER]);
  });
  afterEach(() => {
    store().unregister(CH);
    useChannelStore.setState({ channels: {}, activity: {} });
    vi.useRealTimers();
  });

  it('replays held envelopes past the seed once each', () => {
    const generation = store().beginRecovery(CH);
    for (const seq of [4, 5, 6, 7]) store().apply(text('a1', seq, String(seq)));
    store().seed(CH, generation, MEMBER.id, inProgress('a1', 5, 'S'));
    store().settleRecovery(CH, generation);
    vi.advanceTimersByTime(150);

    expect(turn().events).toEqual([{ type: 'assistant_text', text: 'S67' }]);
    expect(turn().lastSeq).toBe(7);
  });

  it('replaces the turn on a new stream_started', () => {
    store().apply(started('a1', 1));
    store().apply(text('a1', 2, 'old'));
    store().apply(started('a2', 3));

    expect(turn()).toMatchObject({ messageId: 'a2', events: [], terminal: false });
  });

  it('freezes a terminal turn and keeps its events', () => {
    store().apply(started('a1', 1));
    store().apply(text('a1', 2, 'done'));
    store().apply(complete('a1', 3));
    store().apply(text('a1', 4, ' late'));
    vi.advanceTimersByTime(150);

    expect(turn()).toMatchObject({
      terminal: true,
      events: [{ type: 'assistant_text', text: 'done' }],
    });
  });

  it('ignores chats no channel registered', () => {
    store().apply(started('x1', 1, 'other-chat'));

    expect(store().turns).toEqual({});
  });

  it('opens no turn from a finished seed, and the next stream_started opens one', () => {
    const generation = store().beginRecovery(CH);
    store().seed(
      CH,
      generation,
      MEMBER.id,
      makeMessage('a0', { chat_id: CHAT, stream_status: 'completed' }),
    );
    store().settleRecovery(CH, generation);
    expect(turn()).toBeUndefined();

    store().apply(started('a1', 1));
    expect(turn()?.messageId).toBe('a1');
  });

  it('ignores a seed from an older recovery', () => {
    const stale = store().beginRecovery(CH);
    store().beginRecovery(CH);
    store().seed(CH, stale, MEMBER.id, inProgress('a1', 5, 'S'));

    expect(turn()).toBeUndefined();
  });

  it('keeps a turn started live during recovery through the seed and settle', () => {
    const generation = store().beginRecovery(CH);
    store().apply(started('a2', 9));
    store().seed(CH, generation, MEMBER.id, inProgress('a1', 5, 'S'));
    store().settleRecovery(CH, generation);

    expect(turn()?.messageId).toBe('a2');
  });

  it('opens no turn when the member passed while its seed was in flight', () => {
    useChannelStore.getState().holdChannel(CH);
    acceptActivity(1, [MEMBER.id]);
    const generation = store().beginRecovery(CH);
    store().apply(complete('a1', 6));
    acceptActivity(2, []);
    store().seed(CH, generation, MEMBER.id, inProgress('a1', 5, 'S'));

    expect(turn()).toBeUndefined();
  });

  it('opens no turn from a seed whose row already settled', () => {
    useChannelStore.getState().holdChannel(CH);
    const generation = store().beginRecovery(CH);
    useChannelStore.getState().mergeMessages(CH, [finishedRow('a1')]);
    store().seed(CH, generation, MEMBER.id, inProgress('a1', 5, 'S'));

    expect(turn()).toBeUndefined();
  });

  it('drops a rowless turn when activity is accepted through REST', () => {
    acceptActivity(1, [MEMBER.id]);
    store().apply(started('a1', 1));
    acceptActivity(2, []);

    expect(turn()).toBeUndefined();
  });
});
