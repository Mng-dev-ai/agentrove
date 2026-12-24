// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { assignChannelsToMachine, assignChatsToMachine } from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import type { PaginatedChats } from '@/types/api.types';
import type { Chat } from '@/types/chat.types';
import { markChatViewed, prefetchChannelOpen } from './useChatQueries';
import { queryKeys } from './queryKeys';

const REMOTE_ID = 'm1';
const pageKey = queryKeys.machine.chatsPage(REMOTE_ID, 1, false);

function seedUnreadRemoteChat(chatId: string): QueryClient {
  useMachineStore.setState({
    machines: [{ id: REMOTE_ID, name: REMOTE_ID, url: 'https://m1.test', pairing: null }],
  });
  assignChatsToMachine(REMOTE_ID, [chatId]);
  const queryClient = new QueryClient();
  queryClient.setQueryData<PaginatedChats>(pageKey, {
    items: [{ id: chatId, unread: true } as Chat],
    page: 1,
    per_page: 20,
    total: 1,
    pages: 1,
  });
  return queryClient;
}

afterEach(() => {
  vi.restoreAllMocks();
  useMachineStore.setState({ machines: [] });
});

describe('prefetchChannelOpen', () => {
  it('leaves a paired machine alone, which is never online at launch', async () => {
    const getChannel = vi.spyOn(channelService, 'getChannel');
    const listMessages = vi.spyOn(channelService, 'listMessages');
    useMachineStore.setState({
      machines: [{ id: REMOTE_ID, name: REMOTE_ID, url: 'https://m1.test', pairing: null }],
    });
    assignChannelsToMachine(REMOTE_ID, [{ id: 'remote-channel', members: [] }]);

    await prefetchChannelOpen(new QueryClient(), 'remote-channel');

    expect(getChannel).not.toHaveBeenCalled();
    expect(listMessages).not.toHaveBeenCalled();
  });
});

describe('markChatViewed', () => {
  it('clears a remote row at once and refetches its machine only after the stamp lands', async () => {
    const queryClient = seedUnreadRemoteChat('remote-viewed');
    let stamp!: () => void;
    vi.spyOn(chatService, 'markChatViewed').mockReturnValue(
      new Promise<void>((resolve) => {
        stamp = resolve;
      }),
    );

    const viewed = markChatViewed(queryClient, 'remote-viewed');

    expect(queryClient.getQueryData<PaginatedChats>(pageKey)?.items[0].unread).toBe(false);
    expect(queryClient.getQueryState(pageKey)?.isInvalidated).toBe(false);
    stamp();
    await viewed;
    expect(queryClient.getQueryState(pageKey)?.isInvalidated).toBe(true);
  });

  it('leaves the remote pages alone when the stamp fails', async () => {
    const queryClient = seedUnreadRemoteChat('remote-unstamped');
    vi.spyOn(chatService, 'markChatViewed').mockRejectedValue(new Error('offline'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await markChatViewed(queryClient, 'remote-unstamped');

    expect(queryClient.getQueryState(pageKey)?.isInvalidated).toBe(false);
  });
});
