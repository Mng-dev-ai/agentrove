// @vitest-environment jsdom

import { QueryClient, type InfiniteData } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { assignChatsToMachine } from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { useUIStore } from '@/store/uiStore';
import type { PaginatedChats } from '@/types/api.types';
import type { Channel } from '@/types/channel.types';
import type { Chat } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import {
  GLOBAL_WORKSPACE_SENTINEL,
  applyCreatedChat,
  evictThread,
  patchChatInCache,
} from './chatListCache';

const REMOTE_ID = 'm1';

const page = (ids: string[]): PaginatedChats =>
  ({
    items: ids.map((id) => ({ id }) as Chat),
    page: 1,
    per_page: 20,
    total: ids.length,
    pages: 1,
  }) as PaginatedChats;
const ids = (data: PaginatedChats | undefined) => data?.items.map((chat) => chat.id);

let queryClient: QueryClient;
const localKey = [...queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID), { perPage: 20 }];
const globalKey = queryKeys.machine.chatsInfinite(
  LOCAL_MACHINE_ID,
  20,
  GLOBAL_WORKSPACE_SENTINEL,
  null,
  false,
);
const remotePageKey = queryKeys.machine.chatsPage(REMOTE_ID, 1, false);
const isInvalidated = (queryKey: readonly unknown[]) =>
  queryClient.getQueryState(queryKey)?.isInvalidated;

beforeEach(() => {
  queryClient = new QueryClient();
  queryClient.setQueryData<InfiniteData<PaginatedChats>>(localKey, {
    pages: [page(['local-gone', 'local-kept'])],
    pageParams: [1],
  });
  queryClient.setQueryData(remotePageKey, page(['remote-gone', 'remote-kept']));
  queryClient.setQueryData<Channel[]>(queryKeys.channels(LOCAL_MACHINE_ID), [
    { id: 'channel-gone' } as Channel,
    { id: 'channel-kept' } as Channel,
  ]);
  useMachineStore.setState({
    machines: [{ id: REMOTE_ID, name: REMOTE_ID, url: 'https://m1.test', pairing: null }],
  });
});

afterEach(() => {
  useMachineStore.setState({ machines: [] });
  useUIStore.setState({ lastThread: null });
});

describe('evictThread', () => {
  it('drops a gone chat or channel from every cached list and keeps the rest', () => {
    evictThread(queryClient, { kind: 'chat', id: 'local-gone' });
    evictThread(queryClient, { kind: 'chat', id: 'remote-gone' });
    evictThread(queryClient, { kind: 'channel', id: 'channel-gone' });

    const local = queryClient.getQueryData<InfiniteData<PaginatedChats>>(localKey);
    expect(ids(local?.pages[0])).toEqual(['local-kept']);
    expect(ids(queryClient.getQueryData<PaginatedChats>(remotePageKey))).toEqual(['remote-kept']);
    expect(
      queryClient
        .getQueryData<Channel[]>(queryKeys.channels(LOCAL_MACHINE_ID))
        ?.map((channel) => channel.id),
    ).toEqual(['channel-kept']);
  });

  it('drops a chat from a machine page without knowing which machine it came from', () => {
    evictThread(queryClient, { kind: 'chat', id: 'remote-gone' });

    expect(ids(queryClient.getQueryData<PaginatedChats>(remotePageKey))).toEqual(['remote-kept']);
  });

  it.each([
    { lastThread: { kind: 'chat' as const, id: 'gone' }, left: null },
    { lastThread: { kind: 'channel' as const, id: 'gone' }, left: 'channel' },
    { lastThread: { kind: 'chat' as const, id: 'kept' }, left: 'chat' },
  ])('leaves $left recorded when chat gone goes and $lastThread was', ({ lastThread, left }) => {
    useUIStore.setState({ lastThread });

    evictThread(queryClient, { kind: 'chat', id: 'gone' });

    expect(useUIStore.getState().lastThread).toEqual(left && lastThread);
  });
});

describe('patchChatInCache', () => {
  it('patches a machine page row in place and keeps its pending invalidation', async () => {
    await queryClient.invalidateQueries({ queryKey: remotePageKey });
    const before = queryClient.getQueryData<PaginatedChats>(remotePageKey);

    patchChatInCache(queryClient, 'remote-gone', (chat) => ({ ...chat, title: 'renamed' }));

    const after = queryClient.getQueryData<PaginatedChats>(remotePageKey);
    expect(after?.items[0].title).toBe('renamed');
    expect(after?.items[1]).toBe(before?.items[1]);
    expect(isInvalidated(remotePageKey)).toBe(true);
  });
});

describe('applyCreatedChat', () => {
  it('invalidates the sub-thread list that still holds a chat created without a parent', async () => {
    queryClient.setQueryData(queryKeys.subThreads('old-parent'), [
      { id: 'promoted', parent_chat_id: 'old-parent' } as Chat,
    ]);
    queryClient.setQueryData(queryKeys.subThreads('other-parent'), [
      { id: 'sibling', parent_chat_id: 'other-parent' } as Chat,
    ]);

    await applyCreatedChat(queryClient, { id: 'promoted', parent_chat_id: null } as Chat);

    expect(isInvalidated(queryKeys.subThreads('old-parent'))).toBe(true);
    expect(isInvalidated(queryKeys.subThreads('other-parent'))).toBe(false);
  });

  it("invalidates a remote chat's machine lists and leaves local lists alone", async () => {
    queryClient.setQueryData(globalKey, { pages: [page(['local-1'])], pageParams: [1] });
    queryClient.setQueryData(queryKeys.machine.workspaces(REMOTE_ID), []);
    const globalBefore = queryClient.getQueryData(globalKey);
    assignChatsToMachine(REMOTE_ID, ['remote-fork']);

    await applyCreatedChat(queryClient, { id: 'remote-fork', parent_chat_id: null } as Chat);

    expect(isInvalidated(remotePageKey)).toBe(true);
    expect(isInvalidated(queryKeys.machine.workspaces(REMOTE_ID))).toBe(true);
    expect(queryClient.getQueryData(globalKey)).toBe(globalBefore);
    expect(isInvalidated(globalKey)).toBe(false);
  });

  it('inserts a local chat at the head of the global list without refetching it', async () => {
    queryClient.setQueryData(globalKey, { pages: [page(['local-1'])], pageParams: [1] });

    await applyCreatedChat(queryClient, { id: 'local-new', parent_chat_id: null } as Chat);

    const global = queryClient.getQueryData<InfiniteData<PaginatedChats>>(globalKey);
    expect(ids(global?.pages[0])).toEqual(['local-new', 'local-1']);
    expect(isInvalidated(globalKey)).toBe(false);
  });
});
