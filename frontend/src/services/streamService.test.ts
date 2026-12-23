// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { useChannelStore } from '@/store/channelStore';
import { useChannelTurnStore } from '@/store/channelTurnStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import type { ChannelEnvelope, ChannelMember } from '@/types/channel.types';
import type { MessageAttachment } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { StreamEnvelope } from '@/types/stream.types';
import { authStorage, chatStorage } from '@/utils/storage';

interface Handlers {
  onOpen: (open: { afterGap: boolean }) => void;
  onEnvelopeData: (raw: string) => void;
}

const h = vi.hoisted(() => ({
  onOpen: vi.fn<Handlers['onOpen']>(),
  onEnvelopeData: vi.fn<Handlers['onEnvelopeData']>(),
  checkChatStatus: vi.fn(),
}));

vi.mock('@/services/streamConnection', () => ({
  streamConnection: {
    configure: (handlers: Handlers) => {
      h.onOpen.mockImplementation(handlers.onOpen);
      h.onEnvelopeData.mockImplementation(handlers.onEnvelopeData);
    },
    requestReplay: vi.fn(),
  },
}));

vi.mock('@/services/chatService', () => ({ chatService: { checkChatStatus: h.checkChatStatus } }));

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

describe('streamService channel lists on open', () => {
  afterEach(() => queryClient.clear());

  it.each([
    { afterGap: false, ageMs: 0, refreshed: false },
    { afterGap: false, ageMs: 30_000, refreshed: true },
    { afterGap: true, ageMs: 0, refreshed: true },
  ])('afterGap $afterGap, age $ageMs ms: refreshed $refreshed', (row) => {
    const queryKey = queryKeys.channels(LOCAL_MACHINE_ID);
    queryClient.setQueryData(queryKey, [], { updatedAt: Date.now() - row.ageMs });

    h.onOpen({ afterGap: row.afterGap });

    expect(queryClient.getQueryState(queryKey)?.isInvalidated).toBe(row.refreshed);
  });
});

describe('streamService queue handoff', () => {
  it('puts a video from video_attachments into the attachments', () => {
    const video: MessageAttachment = {
      id: 'v1',
      message_id: 'u1',
      file_url: '/v',
      file_type: 'video',
      created_at: '2026-01-01T00:00:00Z',
    };
    const onQueueProcess = vi.fn();
    useStreamStore.getState().addStream({
      id: 'stream',
      chatId: 'chat',
      messageId: 'a0',
      startTime: 0,
      isActive: true,
      callbacks: { onQueueProcess },
    });

    deliver({
      chatId: 'chat',
      messageId: 'a0',
      streamId: 's1',
      seq: 9,
      kind: 'queue_processing',
      payload: {
        queued_message_id: 'q1',
        user_message_id: 'u1',
        assistant_message_id: 'a1',
        checkpoint_id: null,
        content: 'watch',
        model_id: 'model',
        attachments: [],
        video_attachments: [video],
        prior_duration_ms: null,
      },
    });

    expect(onQueueProcess).toHaveBeenCalledWith(expect.objectContaining({ attachments: [video] }));
  });
});

describe('streamService end of an older turn', () => {
  const approval = (id: string, seq: number) => ({
    request_id: id,
    tool_name: 'Bash',
    tool_input: {},
    options: [],
    seq,
  });

  beforeEach(() => {
    void authStorage.setTokens('access', 'refresh');
    useStreamStore.setState({
      activeStreams: new Map(),
      activeStreamMetadata: [],
      completedChatIds: new Set(),
    });
    usePermissionStore.setState({ pendingRequests: new Map() });
    localStorage.clear();
  });

  it.each([
    { kind: 'complete', payload: { status: 'completed' } },
    { kind: 'error', payload: { error: 'failed' } },
  ])('restores the newer turn after a replayed $kind', async ({ kind, payload }) => {
    const chatId = `chat-${kind}`;
    const store = useStreamStore.getState();
    store.addStream({ id: 's', chatId, messageId: 'a', startTime: 0, isActive: true });
    store.addStreamMetadata({ chatId, messageId: 'b', startTime: 0 });
    usePermissionStore.setState({
      pendingRequests: new Map([[chatId, [approval('ra', 1), approval('rb', 5)]]]),
    });
    h.checkChatStatus.mockResolvedValue({
      has_active_task: true,
      pending_permissions: [approval('rb', 5)],
    });

    deliver({
      chatId,
      messageId: 'a',
      streamId: 's1',
      seq: 4,
      kind,
      payload,
    } as StreamEnvelope);
    await vi.waitFor(() =>
      expect(usePermissionStore.getState().pendingRequests.get(chatId)).toEqual([
        approval('rb', 5),
      ]),
    );

    const { activeStreamMetadata, completedChatIds } = useStreamStore.getState();
    expect(activeStreamMetadata.map((meta) => meta.messageId)).toEqual(['b']);
    expect(completedChatIds.size).toBe(0);
  });
});
