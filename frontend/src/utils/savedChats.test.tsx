// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { evictThread } from '@/hooks/queries/chatListCache';
import { queryKeys } from '@/hooks/queries/queryKeys';
import {
  prefetchChatOpen,
  useArchiveChatMutation,
  useDeleteAllChatsMutation,
  useDeleteChatMutation,
  useInfiniteMessagesQuery,
} from '@/hooks/queries/useChatQueries';
import { useDeleteWorkspaceMutation } from '@/hooks/queries/useWorkspaceQueries';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { workspaceService } from '@/services/workspaceService';
import { forgetChannel } from '@/store/forgetChat';
import { assignChatsToMachine } from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { makeMessage } from '@/test/fixtures';
import type { PaginatedMessages } from '@/types/api.types';
import type { Chat, Message } from '@/types/chat.types';
import { ServiceError } from '@/types/errors.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { invalidateSessionAndRedirect } from '@/utils/authSession';
import { dropSavedChats, readSavedChat } from './savedChats';
import { authStorage, savedChatsStorage } from './storage';

const KEY = 'agentrove-saved-chats';
const platform = vi.hoisted(() => ({ isMobile: true }));
vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => platform.isMobile,
}));

const signIn = (user: string) =>
  authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: user }))}.s`, `refresh-${user}`);
const pageOf = (items: Message[]): PaginatedMessages => ({
  items,
  next_cursor: 'older',
  has_more: true,
});
const messageOf = (chatId: string, text = 'text') =>
  makeMessage(`${chatId}-m`, { chat_id: chatId, content_text: text });
const copyOf = (id: string, savedAt = Date.now()) => ({ id, savedAt, items: [messageOf(id)] });
const savedIds = () => savedChatsStorage.read().map(({ id }) => id);

// Loads the app's modules again, as a restart does, with this under the key and user-A signed in
async function relaunch(chats: unknown, version = 1) {
  localStorage.setItem(KEY, JSON.stringify({ v: version, accountId: 'user-A', chats }));
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  vi.resetModules();
  const { persistOptions } = await import('@/lib/queryClient');
  await persistOptions.persister.restoreClient();
  const queries = await import('@/hooks/queries/useChatQueries');
  return renderHook(() => queries.useInfiniteMessagesQuery('c1'), {
    wrapper: wrapperFor(newClient()),
  }).result.current;
}

const held = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
};

const newClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 5 * 60 * 1000 } } });
const wrapperFor =
  (client: QueryClient) =>
  ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
const openMessages = (chatId: string, client = newClient()) =>
  renderHook(() => useInfiniteMessagesQuery(chatId), { wrapper: wrapperFor(client) });

let getMessages: MockInstance<typeof chatService.getMessages>;
let getChat: MockInstance<typeof chatService.getChat>;

beforeEach(async () => {
  platform.isMobile = true;
  vi.stubGlobal('innerWidth', 390);
  getChat = vi.spyOn(chatService, 'getChat').mockReturnValue(new Promise(() => {}));
  getMessages = vi
    .spyOn(chatService, 'getMessages')
    .mockImplementation(async (chatId) => pageOf([messageOf(chatId)]));
  await signIn('user-A');
  savedChatsStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('reading and writing copies', () => {
  it('shows the copy without older pages, asks the server, and shows its page instead', async () => {
    savedChatsStorage.write([{ ...copyOf('c1'), items: [messageOf('c1', 'copy')] }]);
    const answer = held<PaginatedMessages>();
    getMessages.mockReturnValue(answer.promise);
    const client = newClient();
    void prefetchChatOpen(client, 'c1');
    const { result } = openMessages('c1', client);

    expect(result.current.data?.pages[0].items[0].content_text).toBe('copy');
    expect(result.current.hasNextPage).toBe(false);
    expect(getMessages).toHaveBeenCalledTimes(1);

    await act(async () => answer.resolve(pageOf([messageOf('c1', 'server')])));
    await waitFor(() => expect(result.current.data?.pages[0].items[0].content_text).toBe('server'));
    expect(result.current.hasNextPage).toBe(true);
    expect(getMessages).toHaveBeenCalledTimes(1);
  });

  it.each([
    { place: 'outside the phone app', isMobile: false, chatId: 'c1' },
    { place: "for a paired machine's chat", isMobile: true, chatId: 'remote' },
  ])('neither reads nor writes $place', async ({ isMobile, chatId }) => {
    useMachineStore
      .getState()
      .addMachine({ id: 'vps', name: 'vps', url: 'https://vps.ts.net', pairing: null });
    assignChatsToMachine('vps', ['remote']);
    savedChatsStorage.write([copyOf(chatId)]);
    platform.isMobile = isMobile;
    const stored = localStorage.getItem(KEY);
    const answer = held<PaginatedMessages>();
    getMessages.mockReturnValue(answer.promise);
    const touches = [vi.spyOn(savedChatsStorage, 'read'), vi.spyOn(savedChatsStorage, 'write')];
    const { result } = openMessages(chatId);
    expect(result.current.data).toBeUndefined();

    await act(async () => answer.resolve(pageOf([messageOf(chatId, 'server')])));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    for (const touch of touches) expect(touch).not.toHaveBeenCalled();
    expect(localStorage.getItem(KEY)).toBe(stored);
  });

  it('keeps five chats, most recently read first, and none for more than a day', async () => {
    vi.useFakeTimers();
    const client = newClient();
    for (const id of ['1', '2', '3', '4', '5', '1', '6']) {
      await vi.advanceTimersByTimeAsync(1000);
      client.removeQueries({ queryKey: queryKeys.messages(id) });
      void prefetchChatOpen(client, id);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(savedIds()).toEqual(['6', '1', '5', '4', '3']);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000 - 500);
    expect(readSavedChat('5')).toBeUndefined();
    expect(savedIds()).toEqual(['6']);
    expect(localStorage.getItem(KEY)).not.toContain('"5"');
  });

  it('keeps the newest messages that fit, and no copy when none does', async () => {
    const long = (id: string, chars: number) =>
      makeMessage(id, { chat_id: 'c1', content_text: 'x'.repeat(chars) });
    getMessages.mockResolvedValue(
      pageOf([long('new', 30_000), long('mid', 25_000), long('old', 25_000)]),
    );
    const first = openMessages('c1');
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    expect(savedChatsStorage.read()[0].items.map(({ id }) => id)).toEqual(['new', 'mid']);

    getMessages.mockResolvedValue(pageOf([long('huge', 60_000), long('old', 10)]));
    await act(() => first.result.current.refetch());
    expect(savedIds()).toEqual([]);
  });

  it('shows the copy at tablet width too', () => {
    savedChatsStorage.write([copyOf('c1')]);
    vi.stubGlobal('innerWidth', 1024);
    expect(openMessages('c1').result.current.data?.pages[0].items[0].content_text).toBe('text');
  });

  it('loads the messages when the storage refuses the copy', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const { result } = openMessages('c1');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it('saves nothing for an id spelled differently from the one the server uses', async () => {
    getMessages.mockResolvedValue(pageOf([messageOf('c1')]));
    const { result } = openMessages('C1');
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(savedIds()).toEqual([]);
  });

  it('saves nothing for a chat whose detail said archived before the messages answered', async () => {
    const client = newClient();
    client.setQueryData(queryKeys.chat('c1'), { id: 'c1', archived_at: '2026-01-01' } as Chat);
    const { result } = openMessages('c1', client);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(savedIds()).toEqual([]);
  });
});

describe('a relaunch', () => {
  it('shows the copy saved before it', async () => {
    const { data } = await relaunch([copyOf('c1')]);
    expect(data?.pages[0].items[0].content_text).toBe('text');
  });

  it('discards copies saved in another format', async () => {
    expect((await relaunch([copyOf('c1')], 0)).data).toBeUndefined();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it.each([
    { chats: {} },
    { chats: [null] },
    { chats: [{ ...copyOf('c1'), id: 1 }] },
    { chats: [{ ...copyOf('c1'), savedAt: 'today' }] },
    { chats: [{ ...copyOf('c1'), items: {} }] },
    { chats: [{ ...copyOf('c1'), items: [null] }] },
    { chats: [{ ...copyOf('c1'), items: [messageOf('c2')] }] },
  ])('removes a malformed key and still opens the chat: $chats', async ({ chats }) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect((await relaunch(chats)).isLoading).toBe(true);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});

describe('accounts', () => {
  it('neither shows nor writes copies once another account is signed in', async () => {
    savedChatsStorage.write([copyOf('kept')]);
    const stored = localStorage.getItem(KEY);
    const answer = held<PaginatedMessages>();
    getMessages.mockReturnValue(answer.promise);
    const { result } = openMessages('c1');

    await signIn('user-B');
    expect(readSavedChat('kept')).toBeUndefined();
    await act(async () => answer.resolve(pageOf([messageOf('c1')])));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(localStorage.getItem(KEY)).toBe(stored);
  });

  it('removes the copies on a sign-out, on the login page too', () => {
    savedChatsStorage.write([copyOf('c1')]);
    history.replaceState(null, '', '/login');
    invalidateSessionAndRedirect();
    expect(localStorage.getItem(KEY)).toBeNull();
    expect(readSavedChat('c1')).toBeUndefined();
  });
});

describe('removals', () => {
  const renderDelete = (client: QueryClient) =>
    renderHook(() => useDeleteChatMutation(), { wrapper: wrapperFor(client) }).result.current;

  beforeEach(() => {
    vi.spyOn(chatService, 'deleteChat').mockResolvedValue(undefined);
    vi.spyOn(chatService, 'getSubThreads').mockResolvedValue([{ id: 'child' } as Chat]);
  });

  it('removes a copy saved while the chat was being deleted, with its sub-threads', async () => {
    const client = newClient();
    const deletion = held<void>();
    vi.mocked(chatService.deleteChat).mockReturnValue(deletion.promise);
    savedChatsStorage.write([copyOf('child'), copyOf('other')]);
    const { mutateAsync } = renderDelete(client);
    let deleting: Promise<unknown> | undefined;
    act(() => {
      deleting = mutateAsync('c1');
    });
    const { result, unmount } = openMessages('c1', client);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(savedIds()).toEqual(['c1', 'child', 'other']);
    unmount();

    await act(async () => {
      deletion.resolve();
      await deleting;
    });
    expect(savedIds()).toEqual(['other']);
  });

  it('does not save an answer that was asked for before the delete', async () => {
    const client = newClient();
    const answer = held<PaginatedMessages>();
    getMessages.mockReturnValueOnce(answer.promise);
    openMessages('c1', client);
    const { mutateAsync } = renderDelete(client);
    await act(() => mutateAsync('c1'));
    await act(async () => answer.resolve(pageOf([messageOf('c1')])));
    expect(savedIds()).toEqual([]);
  });

  it('saves nothing when the server refuses a read sent after the delete', async () => {
    const client = newClient();
    savedChatsStorage.write([copyOf('c1')]);
    const { mutateAsync } = renderDelete(client);
    await act(() => mutateAsync('c1'));
    getMessages.mockRejectedValue(new Error('denied'));
    const { result } = openMessages('c1', client);
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(savedIds()).toEqual([]);
  });

  it('removes the copies of a deleted channel’s member chats', () => {
    savedChatsStorage.write([copyOf('member'), copyOf('other')]);
    forgetChannel({ id: 'ch', anchor_chat_id: 'anchor', members: [{ chat_id: 'member' }] });
    expect(savedIds()).toEqual(['other']);
  });

  it.each([
    { read: 'messages', status: 403 },
    { read: 'detail', status: 404 },
  ])('removes a copy left before the server refused its $read', async ({ read, status }) => {
    savedChatsStorage.write([copyOf('c1'), copyOf('other')]);
    const refusal = held<never>();
    getMessages.mockReturnValue(read === 'messages' ? refusal.promise : new Promise(() => {}));
    getChat.mockReturnValue(read === 'detail' ? refusal.promise : new Promise(() => {}));
    const client = newClient();
    void prefetchChatOpen(client, 'c1');
    const { result, unmount } = openMessages('c1', client);
    expect(result.current.data).toBeDefined();
    unmount();

    refusal.resolve(
      Promise.reject(new ServiceError('gone', undefined, undefined, status)) as never,
    );
    await waitFor(() => expect(savedIds()).toEqual(['other']));
    expect(client.getQueryData(queryKeys.messages('c1'))).toBeUndefined();
  });

  it('removes every copy when the sub-threads of a deleted chat are unknown', async () => {
    vi.mocked(chatService.getSubThreads).mockRejectedValue(new Error('offline'));
    savedChatsStorage.write([copyOf('c1'), copyOf('child')]);
    const { mutateAsync } = renderDelete(newClient());
    await act(() => mutateAsync('c1'));
    expect(savedIds()).toEqual([]);
  });

  it('leaves nothing stored when the storage refuses the copies that stay', () => {
    savedChatsStorage.write([copyOf('c1'), copyOf('other')]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    dropSavedChats((id) => id === 'c1');
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('removes the messages in memory of a chat that is gone', () => {
    const client = newClient();
    client.setQueryData(queryKeys.messages('c1'), { pages: [pageOf([])], pageParams: [undefined] });
    evictThread(client, { kind: 'chat', id: 'c1' });
    expect(client.getQueryData(queryKeys.messages('c1'))).toBeUndefined();
  });

  it('does not save an answer that was asked for before all chats were deleted', async () => {
    const answer = held<PaginatedMessages>();
    getMessages.mockReturnValue(answer.promise);
    const { result } = openMessages('c1');
    savedChatsStorage.clear();
    await act(async () => answer.resolve(pageOf([messageOf('c1')])));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(savedIds()).toEqual([]);
  });

  it('removes every copy with all chats, even when the channel list then fails', async () => {
    savedChatsStorage.write([copyOf('c1')]);
    vi.spyOn(chatService, 'deleteAllChats').mockResolvedValue(undefined);
    vi.spyOn(channelService, 'listChannels').mockRejectedValue(new Error('offline'));
    const { result } = renderHook(() => useDeleteAllChatsMutation(), {
      wrapper: wrapperFor(newClient()),
    });
    await act(() => result.current.mutateAsync());
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('removes every copy with a workspace of which nothing is cached', async () => {
    savedChatsStorage.write([copyOf('c1')]);
    vi.spyOn(workspaceService, 'deleteWorkspace').mockResolvedValue(undefined);
    const { result } = renderHook(() => useDeleteWorkspaceMutation(), {
      wrapper: wrapperFor(newClient()),
    });
    await act(() => result.current.mutateAsync({ machineId: LOCAL_MACHINE_ID, workspaceId: 'w1' }));
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  describe('archiving a chat', () => {
    const archive = (client = newClient()) => {
      const { result } = renderHook(() => useArchiveChatMutation(), {
        wrapper: wrapperFor(client),
      });
      return act(() => result.current.mutateAsync({ chatId: 'c1', archived: true }));
    };

    beforeEach(() => {
      vi.spyOn(chatService, 'archiveChat').mockResolvedValue({
        id: 'c1',
        archived_at: '2026-01-01',
      } as Chat);
      savedChatsStorage.write([copyOf('c1'), copyOf('child'), copyOf('other')]);
    });

    it('removes its copy and that of a sub-thread nothing is cached of', async () => {
      await archive();
      await waitFor(() => expect(savedIds()).toEqual(['other']));
    });

    it('removes the copy of a sub-thread missing from a cached list', async () => {
      const client = newClient();
      client.setQueryData(queryKeys.subThreads('c1'), []);
      await archive(client);
      await waitFor(() => expect(savedIds()).toEqual(['other']));
    });

    it('removes every copy when its sub-threads are unknown', async () => {
      vi.mocked(chatService.getSubThreads).mockRejectedValue(new Error('offline'));
      await archive();
      await waitFor(() => expect(savedIds()).toEqual([]));
    });

    it('asks for no sub-threads when no other copy remains', async () => {
      savedChatsStorage.write([copyOf('c1')]);
      await archive();
      expect(savedIds()).toEqual([]);
      expect(chatService.getSubThreads).not.toHaveBeenCalled();
    });

    it("asks for no sub-threads and keeps every copy for a paired machine's chat", async () => {
      useMachineStore
        .getState()
        .addMachine({ id: 'vps', name: 'vps', url: 'https://vps.ts.net', pairing: null });
      assignChatsToMachine('vps', ['remote']);
      vi.mocked(chatService.archiveChat).mockResolvedValue({
        id: 'remote',
        archived_at: '2026-01-01',
      } as Chat);
      await archive();
      expect(savedIds()).toEqual(['c1', 'child', 'other']);
      expect(chatService.getSubThreads).not.toHaveBeenCalled();
    });

    it('keeps every copy when it fails', async () => {
      vi.mocked(chatService.archiveChat).mockRejectedValue(new Error('offline'));
      await expect(archive()).rejects.toThrow('offline');
      expect(savedIds()).toEqual(['c1', 'child', 'other']);
      expect(chatService.getSubThreads).not.toHaveBeenCalled();
    });
  });

  it('deletes a chat with its cached sub-thread list', async () => {
    const client = newClient();
    client.setQueryData(queryKeys.subThreads('c1'), [{ id: 'child' } as Chat]);
    savedChatsStorage.write([copyOf('c1'), copyOf('child'), copyOf('other')]);
    const { mutateAsync } = renderDelete(client);
    await act(() => mutateAsync('c1'));
    expect(savedIds()).toEqual(['other']);
    expect(chatService.getSubThreads).not.toHaveBeenCalled();
  });

  it('removes the copy of a chat whose detail answers archived', async () => {
    savedChatsStorage.write([copyOf('c1')]);
    getMessages.mockReturnValue(new Promise(() => {}));
    getChat.mockResolvedValue({ id: 'c1', archived_at: '2026-01-01' } as Chat);
    void prefetchChatOpen(newClient(), 'c1');
    await waitFor(() => expect(savedIds()).toEqual([]));
  });
});
