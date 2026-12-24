// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCurrentUserQuery } from '@/hooks/queries/useAuthQueries';
import { prefetchChatOpen } from '@/hooks/queries/useChatQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { queryKeys } from '@/hooks/queries/queryKeys';
import {
  addAttachmentInCache,
  insertMessagesInCache,
  updateMessageInCacheForChat,
} from '@/hooks/stream/cachePatch';
import { queryClient as productionClient } from '@/lib/queryClient';
import { authService } from '@/services/authService';
import { chatService } from '@/services/chatService';
import { modelService } from '@/services/modelService';
import { useMachineStore } from '@/store/machineStore';
import { makeMessage } from '@/test/fixtures';
import type { PaginatedMessages } from '@/types/api.types';
import type { Chat, Message, MessageAttachment, Model } from '@/types/chat.types';
import { HEADER_TIMEOUT, ServiceError } from '@/types/errors.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { User } from '@/types/user.types';
import { useChatData } from './useChatData';

const page = { items: [makeMessage('m')], next_cursor: null, has_more: false };
const pageWithOlder = { ...page, next_cursor: 'older', has_more: true };
const timedOut = () => new ServiceError('timed out', HEADER_TIMEOUT);

// Every call stays open until the test settles it
const held = <T,>() => {
  const calls: { resolve: (value: T) => void; reject: (error: Error) => void }[] = [];
  return {
    calls,
    request: () => new Promise<T>((resolve, reject) => calls.push({ resolve, reject })),
  };
};
const settle = (action: () => void) =>
  act(async () => {
    action();
    // Query results reach the hooks over several timer turns
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve));
  });

let client: QueryClient;
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);

beforeEach(() => {
  localStorage.clear();
  client = new QueryClient({ defaultOptions: productionClient.getDefaultOptions() });
  vi.spyOn(modelService, 'getModels').mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  useMachineStore.setState(useMachineStore.getInitialState(), true);
});

describe('thread retry', () => {
  it('also refetches a user query that failed', async () => {
    vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c' } as Chat);
    vi.spyOn(chatService, 'getMessages').mockResolvedValue(page);
    const getUser = vi
      .spyOn(authService, 'getCurrentUser')
      .mockRejectedValueOnce(new Error('unreachable'))
      .mockResolvedValue({ id: 'a' } as User);
    const { result } = renderHook(() => ({ user: useCurrentUserQuery(), chat: useChatData('c') }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.user.isError).toBe(true));

    await act(() => result.current.chat.threadRead.retry());
    await waitFor(() => expect(result.current.user.isSuccess).toBe(true));
    await act(() => result.current.chat.threadRead.retry());
    expect(getUser).toHaveBeenCalledTimes(2);
  });

  it('also refetches a models query that failed, and only then', async () => {
    vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c' } as Chat);
    vi.spyOn(chatService, 'getMessages').mockResolvedValue(page);
    const getModels = vi
      .spyOn(modelService, 'getModels')
      .mockRejectedValueOnce(new ServiceError('timed out', HEADER_TIMEOUT))
      .mockResolvedValue([{ model_id: 'x' } as Model]);
    const { result } = renderHook(() => ({ models: useModelsQuery(), chat: useChatData('c') }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.models.isError).toBe(true));

    await act(() => result.current.chat.threadRead.retry());
    await waitFor(() => expect(result.current.models.isSuccess).toBe(true));
    await act(() => result.current.chat.threadRead.retry());
    expect(getModels).toHaveBeenCalledTimes(2);
  });

  it('replaces a hung refetch of an answered thread and nothing else', async () => {
    const getChat = vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c' } as Chat);
    const reads = held<typeof page>();
    const getMessages = vi
      .spyOn(chatService, 'getMessages')
      .mockResolvedValueOnce(page)
      .mockImplementation(reads.request);
    const { result } = renderHook(() => useChatData('c'), { wrapper });
    await waitFor(() => expect(result.current.threadRead.status).toBe('answered'));
    act(() => void client.invalidateQueries({ queryKey: queryKeys.messages('c') }));
    expect(getMessages).toHaveBeenCalledTimes(2);

    act(() => void result.current.threadRead.retry());
    await settle(() => reads.calls[1].resolve(page));
    expect(getMessages).toHaveBeenCalledTimes(3);
    expect(getChat).toHaveBeenCalledTimes(1);
    expect(client.getQueryState(queryKeys.messages('c'))?.fetchStatus).toBe('idle');
  });
});

describe('a cached chat whose last read failed', () => {
  const lastReadFailed = async () => {
    const chats = held<Chat>();
    const pages = held<PaginatedMessages>();
    const getChat = vi
      .spyOn(chatService, 'getChat')
      .mockResolvedValueOnce({ id: 'c' } as Chat)
      .mockRejectedValueOnce(timedOut())
      .mockImplementation(chats.request);
    const getMessages = vi
      .spyOn(chatService, 'getMessages')
      .mockResolvedValueOnce(page)
      .mockRejectedValueOnce(timedOut())
      .mockImplementation(pages.request);
    await prefetchChatOpen(client, 'c');
    await client.invalidateQueries({ refetchType: 'none' });
    await prefetchChatOpen(client, 'c');
    for (const queryKey of [queryKeys.chat('c'), queryKeys.messages('c')]) {
      expect(client.getQueryState(queryKey)).toMatchObject({
        status: 'error',
        fetchStatus: 'idle',
        data: expect.anything(),
      });
    }
    getChat.mockClear();
    getMessages.mockClear();
    const expectReads = (count: number) => {
      expect(getChat).toHaveBeenCalledTimes(count);
      expect(getMessages).toHaveBeenCalledTimes(count);
    };
    return { chats, pages, expectReads };
  };

  it('joins the read that the tap started', async () => {
    const { expectReads } = await lastReadFailed();
    void prefetchChatOpen(client, 'c');
    renderHook(() => useChatData('c'), { wrapper });
    await settle(() => {});
    expectReads(1);
  });

  it('is read again on mount and when a machine comes online', async () => {
    const { chats, pages, expectReads } = await lastReadFailed();
    renderHook(() => useChatData('c'), { wrapper });
    await settle(() => {});
    expectReads(1);

    await settle(() => {
      chats.calls[0].reject(timedOut());
      pages.calls[0].reject(timedOut());
    });
    expectReads(1);
    const store = useMachineStore.getState();
    store.addMachine({ id: 'vps', name: 'vps', url: 'https://vps.ts.net', pairing: null });
    await settle(() => store.setConnection('vps', { status: 'online' }));
    expectReads(2);
  });
});

describe('the status of a thread', () => {
  const answered = async () => {
    vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c' } as Chat);
    const reads = held<PaginatedMessages>();
    vi.spyOn(chatService, 'getMessages')
      .mockResolvedValueOnce(pageWithOlder)
      .mockImplementation(reads.request);
    const { result, rerender } = renderHook(({ chatId }) => useChatData(chatId), {
      wrapper,
      initialProps: { chatId: 'c' },
    });
    await waitFor(() => expect(result.current.threadRead.status).toBe('answered'));
    await settle(() => {});
    return { result, rerender, calls: reads.calls };
  };
  const refetch = () =>
    settle(() => void client.invalidateQueries({ queryKey: queryKeys.messages('c') }));

  it('stays failed while the messages are read again', async () => {
    const { result, calls } = await answered();
    await refetch();
    expect(result.current.threadRead).toMatchObject({ status: 'answered', isRetrying: false });
    await settle(() => calls[0].reject(timedOut()));
    expect(result.current.threadRead).toMatchObject({ status: 'outdated', isRetrying: false });

    await settle(() => void result.current.threadRead.retry());
    expect(calls).toHaveLength(2);
    expect(result.current.threadRead).toMatchObject({ status: 'outdated', isRetrying: true });
    await settle(() => calls[1].resolve(page));
    expect(result.current.threadRead.status).toBe('answered');
  });

  it('stays without models while they are read again', async () => {
    const models = held<Model[]>();
    vi.mocked(modelService.getModels).mockImplementation(models.request);
    const { result } = await answered();
    await settle(() => models.calls[0].reject(timedOut()));
    expect(result.current.threadRead).toMatchObject({ status: 'modelless', isRetrying: false });

    await settle(() => void result.current.threadRead.retry());
    expect(result.current.threadRead).toMatchObject({ status: 'modelless', isRetrying: true });
    await settle(() => models.calls[1].resolve([]));
    expect(result.current.threadRead.status).toBe('answered');
  });

  const olderPageFailed = async () => {
    const pane = await answered();
    await settle(() => void pane.result.current.messagesQuery.fetchNextPage());
    await settle(() => pane.calls[0].reject(timedOut()));
    expect(pane.result.current.messagesQuery.isFetchNextPageError).toBe(true);
    expect(pane.result.current.threadRead.status).toBe('truncated');
    return pane;
  };

  it('stays truncated through a refetch after an older page failed', async () => {
    const { result, calls } = await olderPageFailed();
    await refetch();
    expect(calls).toHaveLength(2);
    expect(result.current.threadRead.status).toBe('truncated');
    await settle(() => calls[1].resolve(pageWithOlder));
    expect(result.current.messagesQuery.isSuccess).toBe(true);
    expect(result.current.threadRead).toMatchObject({ status: 'truncated', isRetrying: false });
  });

  it('stays truncated when a refetch cancels the retry, until a retry loads the page', async () => {
    const { result, calls } = await olderPageFailed();
    await settle(() => void result.current.threadRead.retry());
    expect(result.current.threadRead).toMatchObject({ status: 'truncated', isRetrying: true });
    await refetch();
    await settle(() => calls[2].resolve(pageWithOlder));
    await settle(() => calls[1].resolve(page));
    expect(result.current.messagesQuery.data?.pages).toHaveLength(1);
    expect(result.current.threadRead).toMatchObject({ status: 'truncated', isRetrying: false });

    await settle(() => void result.current.threadRead.retry());
    await settle(() => calls[3].resolve(pageWithOlder));
    expect(result.current.messagesQuery.data?.pages).toHaveLength(2);
    expect(result.current.threadRead.status).toBe('answered');
  });

  it('is not truncated by an older page that failed in another chat', async () => {
    const { result, rerender, calls } = await olderPageFailed();
    rerender({ chatId: 'other' });
    await settle(() => calls[1].resolve(pageWithOlder));
    expect(result.current.messagesQuery.hasNextPage).toBe(true);
    expect(result.current.threadRead.status).toBe('answered');
  });
});

describe('a messages read that starts after live output', () => {
  const reply = (text: string, lastSeq: number, overrides: Partial<Message> = {}) =>
    makeMessage('reply', {
      stream_status: 'in_progress',
      content_text: text,
      last_seq: lastSeq,
      ...overrides,
    });
  const replyPage = (row: Message) => ({ ...page, items: [row, ...page.items] });
  const goLive = async () => {
    vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c' } as Chat);
    const getMessages = vi
      .spyOn(chatService, 'getMessages')
      .mockResolvedValue(replyPage(reply('saved', 5)));
    const pane = renderHook(() => useChatData('c'), { wrapper });
    await waitFor(() => expect(pane.result.current.threadRead.status).toBe('answered'));
    pane.unmount();
    updateMessageInCacheForChat(client, 'c', 'reply', (message) => ({
      ...message,
      content_text: 'saved and live',
      last_seq: 9,
    }));
    return getMessages;
  };
  const reopen = async () => {
    const pane = renderHook(() => useChatData('c'), { wrapper });
    await settle(() => {});
    return pane.result.current.fetchedMessages.find(({ id }) => id === 'reply');
  };

  it('keeps the live text after a handoff off screen', async () => {
    const getMessages = await goLive();
    await client.invalidateQueries({ queryKey: queryKeys.messages('c') });
    expect(await reopen()).toMatchObject({ content_text: 'saved and live', last_seq: 9 });
    expect(getMessages).toHaveBeenCalledTimes(2);
  });

  it('keeps the live text once the page is stale', async () => {
    const getMessages = await goLive();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 6 * 60_000);
    expect(await reopen()).toMatchObject({ content_text: 'saved and live', last_seq: 9 });
    expect(getMessages).toHaveBeenCalledTimes(2);
  });

  it('adds the attachments of the answer to those of the live row', async () => {
    const file = (id: string) => ({ id }) as MessageAttachment;
    const getMessages = await goLive();
    addAttachmentInCache(client, 'c', 'reply', file('a'));
    addAttachmentInCache(client, 'c', 'reply', file('c'));
    getMessages.mockResolvedValue(
      replyPage(reply('saved', 5, { attachments: [file('a'), file('b')], checkpoint_id: 'k' })),
    );
    await client.invalidateQueries({ queryKey: queryKeys.messages('c') });
    const row = await reopen();
    expect(row).toMatchObject({
      content_text: 'saved and live',
      last_seq: 9,
      checkpoint_id: 'k',
    });
    expect(row?.attachments.map(({ id }) => id).sort()).toEqual(['a', 'b', 'c']);
  });

  it('takes the ended row though its seq is below that of the terminal event', async () => {
    const getMessages = await goLive();
    getMessages.mockResolvedValue(replyPage(reply('final', 8, { stream_status: 'completed' })));
    await client.invalidateQueries({ queryKey: queryKeys.messages('c') });
    expect(await reopen()).toMatchObject({ content_text: 'final', stream_status: 'completed' });
  });

  it('takes the running row over a reply that a lost connection marked as failed', async () => {
    await goLive();
    updateMessageInCacheForChat(client, 'c', 'reply', (message) => ({
      ...message,
      stream_status: 'failed',
    }));
    await client.invalidateQueries({ queryKey: queryKeys.messages('c') });
    expect(await reopen()).toMatchObject({ content_text: 'saved', stream_status: 'in_progress' });
  });
});

describe('a messages read in flight during a turn', () => {
  const flush = (text: string, lastSeq: number) =>
    updateMessageInCacheForChat(client, 'c', 'reply', (message) => ({
      ...message,
      content_text: text,
      last_seq: lastSeq,
    }));
  const texts = (messages: Message[]) => messages.map(({ id, content_text }) => [id, content_text]);

  const openAndSend = async () => {
    const reads = held<typeof page>();
    vi.spyOn(chatService, 'getChat').mockResolvedValue({ id: 'c' } as Chat);
    const getMessages = vi
      .spyOn(chatService, 'getMessages')
      .mockResolvedValueOnce(page)
      .mockImplementation(reads.request);
    const pane = renderHook(() => useChatData('c'), { wrapper });
    await waitFor(() => expect(pane.result.current.threadRead.status).toBe('answered'));
    act(() => void client.invalidateQueries({ queryKey: queryKeys.messages('c') }));
    act(() =>
      insertMessagesInCache(client, 'c', [
        makeMessage('prompt', { role: 'user' }),
        makeMessage('reply'),
      ]),
    );
    expect(reads.calls).toHaveLength(1);
    return { pane, getMessages, read: reads.calls[0] };
  };

  it.each([
    { output: 'more output', later: true, text: 'live reply' },
    { output: 'no further output', later: false, text: 'live' },
  ])('keeps the whole turn on returning after $output', async ({ later, text }) => {
    const { pane, getMessages, read } = await openAndSend();
    act(() => flush('live', 5));
    pane.unmount();
    if (later) flush('live reply', 9);
    await settle(() => read.resolve(page));

    const { result } = renderHook(() => useChatData('c'), { wrapper });
    expect(texts(result.current.fetchedMessages)).toEqual([
      ['m', ''],
      ['prompt', ''],
      ['reply', text],
    ]);
    expect(result.current.threadRead.status).toBe('answered');
    expect(getMessages).toHaveBeenCalledTimes(2);
  });

  it('keeps a prompt and an upload sent just before leaving, before and after the answer', async () => {
    const { pane, read } = await openAndSend();
    act(() => addAttachmentInCache(client, 'c', 'm', { id: 'file' } as MessageAttachment));
    pane.unmount();
    await settle(() => {});

    const { result } = renderHook(() => useChatData('c'), { wrapper });
    const expectTurn = () => {
      const { fetchedMessages } = result.current;
      expect(fetchedMessages.map(({ id }) => id)).toEqual(['m', 'prompt', 'reply']);
      expect(fetchedMessages[0].attachments.map(({ id }) => id)).toEqual(['file']);
    };
    expectTurn();
    await settle(() => read.resolve(page));
    expect(result.current.threadRead.status).toBe('answered');
    expectTurn();
  });

  it('takes the row of the server when it is ahead of the stream', async () => {
    const { pane, read } = await openAndSend();
    act(() => flush('live', 5));
    await settle(() =>
      read.resolve({
        ...page,
        items: [
          makeMessage('reply', { content_text: 'live and more', last_seq: 8 }),
          page.items[0],
        ],
      }),
    );
    expect(texts(pane.result.current.fetchedMessages)).toContainEqual(['reply', 'live and more']);
  });

  it('stays failed through later output when the read fails', async () => {
    const { pane, read } = await openAndSend();
    await settle(() => read.reject(timedOut()));
    expect(pane.result.current.threadRead.status).toBe('outdated');

    await settle(() => flush('live', 5));
    expect(texts(pane.result.current.fetchedMessages)).toContainEqual(['reply', 'live']);
    expect(pane.result.current.threadRead.status).toBe('outdated');
  });

  it('stays due for a refetch through later output', async () => {
    const { pane } = await openAndSend();
    pane.unmount();
    flush('live', 5);
    expect(client.getQueryState(queryKeys.messages('c'))?.isInvalidated).toBe(true);
  });
});

describe('a chat opened from its saved copy', () => {
  it('holds Send through a remount until its detail answers, and no other chat', async () => {
    const chats = held<Chat>();
    const pages = held<PaginatedMessages>();
    vi.spyOn(chatService, 'getChat').mockImplementation(chats.request);
    vi.spyOn(chatService, 'getMessages').mockImplementation(pages.request);
    const open = (chatId: string) => renderHook(() => useChatData(chatId), { wrapper });
    const isHeld = ({ result }: ReturnType<typeof open>) => result.current.threadRead.sendHeld;
    client.setQueryData(queryKeys.machine.settings(LOCAL_MACHINE_ID), {});
    client.setQueryData(
      queryKeys.messages('c'),
      { pages: [page], pageParams: [undefined] },
      { updatedAt: 0 },
    );

    const first = open('c');
    await settle(() => pages.calls[0].resolve(page));
    expect(first.result.current.threadRead.messagesUnconfirmed).toBe(false);
    expect(isHeld(first)).toBe(true);
    first.unmount();

    const other = open('d');
    await settle(() => pages.calls[1].resolve(page));
    expect(isHeld(other)).toBe(false);

    const second = open('c');
    expect(isHeld(second)).toBe(true);
    await settle(() => chats.calls[0].resolve({ id: 'c' } as Chat));
    expect(isHeld(second)).toBe(false);
    second.unmount();

    client.removeQueries({ queryKey: queryKeys.chat('c'), exact: true });
    expect(isHeld(open('c'))).toBe(false);
  });
});
