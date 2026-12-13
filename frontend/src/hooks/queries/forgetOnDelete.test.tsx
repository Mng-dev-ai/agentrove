// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useDeleteChannelMutation } from '@/hooks/queries/useChannelQueries';
import { useDeleteChatMutation } from '@/hooks/queries/useChatQueries';
import { useDeleteWorkspaceMutation } from '@/hooks/queries/useWorkspaceQueries';
import { useChannelStore } from '@/store/channelStore';
import { useChatSettingsStore } from '@/store/chatSettingsStore';
import { useDiffReviewStore } from '@/store/diffReviewStore';
import {
  assignChannelsToMachine,
  assignChatsToMachine,
  channelMachineId,
  chatMachineId,
} from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { useChannelQueueStore, useMessageQueueStore } from '@/store/messageQueueStore';
import { useModelStore } from '@/store/modelStore';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';

const REMOTE_ID = 'machine-remote';
const QUEUED = [{ id: 'q', key: 'q', content: 'x', queuedAt: 0, synced: true, sendingNow: false }];

vi.mock('@/services/chatService', () => ({
  chatService: {
    deleteChat: vi.fn().mockResolvedValue(undefined),
    getSubThreads: vi.fn().mockResolvedValue([{ id: 'child-uncached' }]),
  },
}));

vi.mock('@/services/channelService', () => ({
  channelService: { deleteChannel: vi.fn().mockResolvedValue(undefined) },
}));

vi.mock('@/services/workspaceService', () => ({
  workspaceService: { deleteWorkspace: vi.fn().mockResolvedValue(undefined) },
}));

function wrapperFor(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

function hasModel(chatId: string): boolean {
  return chatId in useModelStore.getState().modelByChat;
}

function channelOf(id: string, parentChatId: string | null = null) {
  return {
    id,
    anchor_chat_id: `${id}-anchor`,
    members: [{ chat_id: `${id}-member` }],
    former_members: [{ chat_id: `${id}-former` }],
    parent_chat_id: parentChatId,
  };
}

function seedChannel(channel: ReturnType<typeof channelOf>): string[] {
  const ids = [channel.id, channel.anchor_chat_id, `${channel.id}-member`, `${channel.id}-former`];
  for (const id of ids) {
    useModelStore.getState().selectModel(id, 'gpt-5');
    useChatSettingsStore.getState().setPermissionMode(id, 'plan');
    useUIStore.setState((state) => ({
      editorByChat: { ...state.editorByChat, [id]: { open: ['a.ts'], selected: 'a.ts' } },
    }));
    useMessageQueueStore.setState((state) => ({ queues: new Map(state.queues).set(id, QUEUED) }));
  }
  useChannelStore.getState().holdChannel(channel.id);
  useChannelQueueStore.setState((state) => ({
    queues: new Map(state.queues).set(channel.id, QUEUED),
  }));
  assignChannelsToMachine(REMOTE_ID, [channel]);
  assignChatsToMachine(REMOTE_ID, [channel.anchor_chat_id]);
  return ids;
}

function expectChannelState(channelId: string, ids: string[], present: boolean): void {
  expect(channelId in useChannelStore.getState().channels).toBe(present);
  expect(useChannelQueueStore.getState().queues.has(channelId)).toBe(present);
  expect(channelMachineId(channelId) === REMOTE_ID).toBe(present);
  for (const id of ids) {
    expect(hasModel(id), id).toBe(present);
    expect(id in useChatSettingsStore.getState().permissionModeByChat, id).toBe(present);
    expect(id in useUIStore.getState().editorByChat, id).toBe(present);
    expect(useMessageQueueStore.getState().queues.has(id), id).toBe(present);
    if (id !== channelId) expect(chatMachineId(id) === REMOTE_ID, id).toBe(present);
  }
}

describe('delete mutations forget per-chat state', () => {
  beforeEach(() => {
    useMachineStore.setState({
      machines: [{ id: REMOTE_ID, name: REMOTE_ID, url: 'https://remote.test', pairing: null }],
      connections: {},
    });
  });

  it('forgets sub-threads the server lists even when their list was never loaded', async () => {
    for (const id of ['parent', 'child-uncached', 'other']) {
      useModelStore.getState().selectModel(id, 'gpt-5');
    }
    const queryClient = new QueryClient();
    const { result } = renderHook(() => useDeleteChatMutation(), {
      wrapper: wrapperFor(queryClient),
    });

    await result.current.mutateAsync('parent');

    expect(hasModel('parent')).toBe(false);
    expect(hasModel('child-uncached')).toBe(false);
    expect(hasModel('other')).toBe(true);
  });

  it('evicts a deleted channel and forgets its anchor, current and former member chats', async () => {
    const gone = channelOf('channel-1');
    const kept = channelOf('channel-2');
    const goneIds = seedChannel(gone);
    const keptIds = seedChannel(kept);
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.channel(gone.id), gone);
    queryClient.setQueryData(queryKeys.channels(REMOTE_ID), [gone, kept]);
    const { result } = renderHook(() => useDeleteChannelMutation(), {
      wrapper: wrapperFor(queryClient),
    });

    await result.current.mutateAsync(gone.id);

    expect(queryClient.getQueryState(queryKeys.channel(gone.id))).toBeUndefined();
    expect(queryClient.getQueryData(queryKeys.channels(REMOTE_ID))).toEqual([kept]);
    expect(queryClient.getQueryState(queryKeys.channels(REMOTE_ID))?.isInvalidated).toBe(true);
    expectChannelState(gone.id, goneIds, false);
    expectChannelState(kept.id, keptIds, true);
  });

  it('evicts cached channels linked to a deleted parent chat', async () => {
    const listed = channelOf('linked-listed', 'parent');
    const detailed = channelOf('linked-detail', 'parent');
    const unlinked = channelOf('unlinked');
    const listedIds = seedChannel(listed);
    const detailedIds = seedChannel(detailed);
    const unlinkedIds = seedChannel(unlinked);
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.channels(LOCAL_MACHINE_ID), [listed, unlinked]);
    queryClient.setQueryData(queryKeys.channel(detailed.id), detailed);
    queryClient.setQueryData(queryKeys.channelMessageActivity(unlinked.id, 'message-1'), {});
    const { result } = renderHook(() => useDeleteChatMutation(), {
      wrapper: wrapperFor(queryClient),
    });

    await result.current.mutateAsync('parent');

    expect(queryClient.getQueryData(queryKeys.channels(LOCAL_MACHINE_ID))).toEqual([unlinked]);
    expect(queryClient.getQueryState(queryKeys.channel(detailed.id))).toBeUndefined();
    expect(queryClient.getQueryState(queryKeys.channels(LOCAL_MACHINE_ID))?.isInvalidated).toBe(
      true,
    );
    expectChannelState(listed.id, listedIds, false);
    expectChannelState(detailed.id, detailedIds, false);
    expectChannelState(unlinked.id, unlinkedIds, true);
  });

  it("forgets a deleted workspace's listed chats, every cached channel copy and diff scopes", async () => {
    for (const id of ['listed-chat', 'anchor', 'member', 'other-chat']) {
      useModelStore.getState().selectModel(id, 'gpt-5');
    }
    useDiffReviewStore.setState({
      reviewedByScope: {
        'sandbox-1\0/repo\0working': ['a.ts\0h'],
        'sandbox-2\0/repo\0working': ['a.ts\0h'],
      },
    });
    const queryClient = new QueryClient();
    queryClient.setQueryData(queryKeys.machine.workspaces(LOCAL_MACHINE_ID), {
      items: [
        { id: 'ws-1', sandbox_id: 'sandbox-1' },
        { id: 'ws-2', sandbox_id: 'sandbox-2' },
      ],
    });
    queryClient.setQueryData(queryKeys.machine.chatsPage(LOCAL_MACHINE_ID, 1, false), {
      items: [
        { id: 'listed-chat', workspace_id: 'ws-1', sandbox_id: 'sandbox-1' },
        { id: 'other-chat', workspace_id: 'ws-2', sandbox_id: 'sandbox-2' },
      ],
    });
    const channel = { id: 'channel-1', workspace_id: 'ws-1', anchor_chat_id: 'anchor' };
    queryClient.setQueryData(queryKeys.channel('channel-1'), {
      ...channel,
      members: [{ chat_id: 'member' }],
    });
    queryClient.setQueryData(queryKeys.channels(LOCAL_MACHINE_ID), [{ ...channel, members: [] }]);
    const { result } = renderHook(() => useDeleteWorkspaceMutation(), {
      wrapper: wrapperFor(queryClient),
    });

    await result.current.mutateAsync({ machineId: LOCAL_MACHINE_ID, workspaceId: 'ws-1' });

    for (const id of ['listed-chat', 'anchor', 'member']) expect(hasModel(id), id).toBe(false);
    expect(hasModel('other-chat')).toBe(true);
    expect(Object.keys(useDiffReviewStore.getState().reviewedByScope)).toEqual([
      'sandbox-2\0/repo\0working',
    ]);
  });
});
