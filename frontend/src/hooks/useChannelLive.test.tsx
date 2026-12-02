// @vitest-environment jsdom
import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useChannelLive } from './useChannelLive';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { channelService } from '@/services/channelService';
import { useChannelStore } from '@/store/channelStore';
import { useChannelTurnStore } from '@/store/channelTurnStore';
import { useChannelQueueStore } from '@/store/messageQueueStore';
import type { ChannelMember, ChannelMessage } from '@/types/channel.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';

const h = vi.hoisted(() => ({ retain: vi.fn(() => () => undefined) }));

vi.mock('@/services/streamConnection', () => ({
  streamConnection: { configure: vi.fn(), requestReplay: vi.fn(), retain: h.retain },
}));
vi.mock('@/services/channelService', () => ({
  channelService: {
    listMessages: vi.fn(async () => []),
    listPermissions: vi.fn(async () => []),
    getMemberActivity: vi.fn(async () => ({
      epoch: 'e1',
      version: 1,
      member_ids: [],
      waiting_member_ids: [],
      retrying_member_ids: [],
    })),
    getMemberTurn: vi.fn(async () => null),
  },
}));
vi.mock('@/hooks/queries/useChannelQueries', () => ({ markChannelViewed: vi.fn() }));

const CH = 'ch1';

const message: ChannelMessage = {
  id: 'r1',
  channel_id: CH,
  seq: 1,
  version: 1,
  author_type: 'user',
  member_id: null,
  content: 'hi',
  status: 'completed',
  audience: null,
  attachments: [],
  tool_call_count: 0,
  duration_ms: null,
  created_at: '2026-01-01T00:00:00Z',
};

const member = (id: string): ChannelMember => ({
  id,
  chat_id: `chat-${id}`,
  model_id: 'model',
  display_name: id,
  persona: null,
  thinking_mode: null,
  permission_mode: 'default',
});

describe('useChannelLive members', () => {
  afterEach(() => {
    useChannelStore.setState({ channels: {}, activity: {} });
    h.retain.mockClear();
  });

  it('keeps the channel held across a new members array and owns an added member', () => {
    vi.spyOn(useChannelQueueStore.getState(), 'fetchQueue').mockResolvedValue();
    const { rerender, unmount } = renderHook(({ members }) => useChannelLive(CH, members), {
      initialProps: { members: [member('m1')] },
    });
    useChannelStore.getState().mergeMessages(CH, [message]);

    rerender({ members: [member('m1')] });
    expect(h.retain).toHaveBeenCalledTimes(1);
    expect(useChannelStore.getState().channels[CH]?.messages).toHaveProperty('r1');

    rerender({ members: [member('m1'), member('m2')] });
    expect(useChannelTurnStore.getState().owns('chat-m2')).toBe(true);
    expect(h.retain).toHaveBeenCalledTimes(1);

    unmount();
    expect(useChannelTurnStore.getState().owns('chat-m1')).toBe(false);
  });
});

describe('useChannelLive turn recovery', () => {
  afterEach(() => {
    useChannelStore.setState({ channels: {}, activity: {} });
    queryClient.clear();
    vi.restoreAllMocks();
    vi.mocked(channelService.getMemberTurn).mockClear();
  });

  const recover = async () => {
    vi.spyOn(useChannelQueueStore.getState(), 'fetchQueue').mockResolvedValue();
    const settle = vi.spyOn(useChannelTurnStore.getState(), 'settleRecovery');
    vi.mocked(channelService.getMemberActivity).mockResolvedValueOnce({
      epoch: 'e1',
      version: 1,
      member_ids: ['m1'],
      waiting_member_ids: [],
      retrying_member_ids: [],
    });
    const { unmount } = renderHook(() => useChannelLive(CH, [member('m1')]));
    await waitFor(() => expect(settle).toHaveBeenCalledWith(CH, expect.any(Number)));
    unmount();
  };

  it('skips the turn request on a machine without channel_member_turn', async () => {
    queryClient.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), {
      instance_id: 'instance-1',
      capabilities: ['workspace_browser'],
    });

    await recover();

    expect(channelService.getMemberTurn).not.toHaveBeenCalled();
  });

  it('requests the turn when the machine capabilities are unknown', async () => {
    await recover();

    expect(channelService.getMemberTurn).toHaveBeenCalledWith(CH, 'm1');
  });
});
