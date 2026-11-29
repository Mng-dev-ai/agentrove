// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChannelStore } from '@/store/channelStore';
import { useChannelTurnStore } from '@/store/channelTurnStore';
import { useStreamStore } from '@/store/streamStore';
import type { ChannelEnvelope, ChannelMember } from '@/types/channel.types';
import type { StreamEnvelope } from '@/types/stream.types';
import { chatStorage } from '@/utils/storage';

const h = vi.hoisted(() => ({ onEnvelopeData: vi.fn<(raw: string) => void>() }));

vi.mock('@/services/streamConnection', () => ({
  streamConnection: {
    configure: (handlers: { onEnvelopeData: (raw: string) => void }) => {
      h.onEnvelopeData.mockImplementation(handlers.onEnvelopeData);
    },
    requestReplay: vi.fn(),
  },
}));

await import('./streamService');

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

const deliver = (envelope: StreamEnvelope | ChannelEnvelope) =>
  h.onEnvelopeData(JSON.stringify(envelope));

const started: StreamEnvelope = {
  chatId: CHAT,
  messageId: 'a1',
  streamId: 's1',
  seq: 3,
  kind: 'stream_started',
  payload: { status: 'started', message_id: 'a1' },
};

const activity = (version: number, memberIds: string[]): ChannelEnvelope => ({
  channelId: CH,
  kind: 'channel_member_activity',
  payload: {
    epoch: 'e1',
    version,
    member_ids: memberIds,
    waiting_member_ids: [],
    retrying_member_ids: [],
  },
});

describe('streamService member-chat envelopes', () => {
  beforeEach(() => useChannelTurnStore.getState().register(CH, [MEMBER]));
  afterEach(() => {
    useChannelTurnStore.getState().unregister(CH);
    useStreamStore.setState({ activeStreams: new Map() });
    useChannelStore.setState({ activity: {} });
    localStorage.clear();
  });

  it('feeds the turn store and leaves the chat stream and cursor alone', () => {
    const onEnvelope = vi.fn();
    useStreamStore.getState().addStream({
      id: 'stream',
      chatId: CHAT,
      messageId: 'a1',
      startTime: 0,
      isActive: true,
      callbacks: { onEnvelope },
    });
    const streamsBefore = useStreamStore.getState().activeStreams;

    deliver(started);

    expect(useChannelTurnStore.getState().turns[CHAT]?.messageId).toBe('a1');
    expect(onEnvelope).not.toHaveBeenCalled();
    expect(useStreamStore.getState().activeStreams).toBe(streamsBefore);
    expect(chatStorage.getEventId(CHAT)).toBeNull();
  });

  it('drops turns only on an accepted activity snapshot', () => {
    deliver(activity(5, [MEMBER.id]));
    deliver(started);

    deliver(activity(4, []));
    expect(useChannelTurnStore.getState().turns[CHAT]).toBeDefined();

    deliver(activity(6, []));
    expect(useChannelTurnStore.getState().turns[CHAT]).toBeUndefined();
  });
});
