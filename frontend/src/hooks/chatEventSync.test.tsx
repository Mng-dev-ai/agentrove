// @vitest-environment jsdom

import { createElement, type ReactNode } from 'react';
import {
  InfiniteQueryObserver,
  QueryClient,
  QueryClientProvider,
  QueryObserver,
  useQuery,
  type QueryKey,
} from '@tanstack/react-query';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  checkChatStatus,
  getChat,
  getSubThreads,
  localSource,
  localStreams,
  machineSource,
  machineStreams,
} = vi.hoisted(() => ({
  checkChatStatus: vi.fn(),
  getChat: vi.fn(),
  getSubThreads: vi.fn(),
  localSource: vi.fn(),
  localStreams: vi.fn(),
  machineSource: vi.fn(),
  machineStreams: vi.fn(),
}));

vi.mock('@/services/chatService', () => ({
  chatService: {
    createChatEventsSource: (machineId: string) =>
      machineId === 'local' ? localSource() : machineSource(),
    getActiveStreams: (machineId: string) =>
      machineId === 'local' ? localStreams() : machineStreams(),
    getChat: (chatId: string) => getChat(chatId),
    getSubThreads: (chatId: string) => getSubThreads(chatId),
    checkChatStatus: (chatId: string) => checkChatStatus(chatId),
  },
}));

import { useChatEvents } from './useChatEvents';
import { useRemoteMachineSync } from './useRemoteMachineSync';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { chatQuery } from '@/hooks/queries/useChatQueries';
import { getMachineClient } from '@/lib/api';
import { serviceCall } from '@/services/base/BaseService';
import { MachineUnavailableError, storeMachineAccess } from '@/services/machineSession';
import {
  assignChannelsToMachine,
  assignChatsToMachine,
  forgetChannelOrigin,
} from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import chatEvents from '@/test/chatEvents.json';
import { CHAT_EVENT_KEYS, makeMessage, readMessagePages, seedMessagePages } from '@/test/fixtures';
import type { Chat, ChatEvent, MessageAttachment } from '@/types/chat.types';
import { NetworkError } from '@/types/errors.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import * as platform from '@/utils/platform';
import { authStorage, savedChatsStorage } from '@/utils/storage';

const MACHINE_ID = 'machine-1';
const OTHER_MACHINE_ID = 'machine-2';
const FIXTURE_EVENTS = chatEvents as ChatEvent[];
const OPENS_TAB: Record<ChatEvent['kind'], boolean> = {
  chat_created: true,
  stream_started: true,
  title_updated: false,
  channel_created: false,
  channel_renamed: false,
  slash_commands_updated: false,
  pane_requested: false,
  chat_archived: false,
  chat_unarchived: false,
  message_attachment_added: false,
};

class FakeEventSource {
  readyState = 1;
  stalled = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (event: Event) => void>();

  addEventListener(name: string, listener: (event: Event) => void) {
    this.listeners.set(name, listener);
  }

  close() {}

  emit(data: string) {
    this.listeners.get('chat_event')?.({ data } as MessageEvent);
  }

  reconnect() {
    this.onerror?.();
    this.onopen?.();
  }
}

const ORIGINS = [
  {
    name: 'local',
    logContext: 'useChatEvents',
    machineId: LOCAL_MACHINE_ID,
    otherMachineId: MACHINE_ID,
    useSync: () => useChatEvents(),
    createSource: localSource,
    getActiveStreams: localStreams,
    own: () => {},
    chatsKey: queryKeys.machine.chatsInfiniteAll(LOCAL_MACHINE_ID) as QueryKey,
    workspacesKey: queryKeys.machine.workspaces(LOCAL_MACHINE_ID) as QueryKey,
    channelsKey: queryKeys.channels(LOCAL_MACHINE_ID) as QueryKey,
  },
  {
    name: 'remote',
    logContext: 'useRemoteMachineSync',
    machineId: MACHINE_ID,
    otherMachineId: OTHER_MACHINE_ID,
    useSync: () => useRemoteMachineSync(MACHINE_ID),
    createSource: machineSource,
    getActiveStreams: machineStreams,
    own: (chatId: string) => assignChatsToMachine(MACHINE_ID, [chatId]),
    chatsKey: queryKeys.machine.chats(MACHINE_ID) as QueryKey,
    workspacesKey: queryKeys.machine.workspaces(MACHINE_ID) as QueryKey,
    channelsKey: queryKeys.channels(MACHINE_ID) as QueryKey,
  },
];

type Origin = (typeof ORIGINS)[number];

let queryClient: QueryClient;
let chatId: string;
let chatCount = 0;

function makeChat(id: string, overrides: Partial<Chat> = {}): Chat {
  return {
    id,
    user_id: 'u1',
    title: 'old title',
    workspace_id: 'w1',
    sandbox_id: `sandbox-${id}`,
    created_at: '2024-01-01T00:00:00Z',
    updated_at: '2024-01-01T00:00:00Z',
    pinned_at: null,
    worktree_cwd: null,
    parent_chat_id: null,
    channel_id: null,
    sub_thread_count: 0,
    session_agent_kind: null,
    unread: false,
    last_model_id: null,
    last_thinking_mode: null,
    last_persona_name: null,
    ...overrides,
  };
}

function paneRequested(id: string, channelId: string | null = null): string {
  const event: ChatEvent = {
    kind: 'pane_requested',
    chat_id: id,
    channel_id: channelId,
    view: 'browser',
  };
  return JSON.stringify(event);
}

function streamStarted(id: string): string {
  const event: ChatEvent = {
    kind: 'stream_started',
    chat_id: id,
    parent_chat_id: 'parent',
    message_id: `message-${id}`,
    attachments: null,
    model_id: 'model-new',
    checkpoint_id: null,
  };
  return JSON.stringify(event);
}

async function mount(origin: Origin): Promise<FakeEventSource> {
  const source = new FakeEventSource();
  origin.createSource.mockResolvedValue(source);
  renderHook(origin.useSync, {
    wrapper: ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client: queryClient }, children),
  });
  await waitFor(() => expect(source.onopen).not.toBeNull());
  return source;
}

function seedLists(origin: Origin): void {
  queryClient.setQueryData(origin.chatsKey, { pages: [], pageParams: [] });
  queryClient.setQueryData(origin.workspacesKey, []);
}

function observeMessages(queryFn: () => Promise<unknown>, id = chatId, staleTime = 0): () => void {
  return new InfiniteQueryObserver(queryClient, {
    queryKey: queryKeys.messages(id),
    queryFn,
    initialPageParam: undefined,
    getNextPageParam: () => 'older',
    staleTime,
  }).subscribe(() => {});
}

function grantAccess(machineId: string): void {
  storeMachineAccess(machineId, { access_token: 'access', expires_at: Date.now() / 1000 + 3600 });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const isInvalidated = (key: QueryKey) => queryClient.getQueryState(key)?.isInvalidated;
const trackedStreams = () =>
  useStreamStore.getState().activeStreamMetadata.map(({ chatId: id, messageId }) => ({
    chatId: id,
    messageId,
  }));

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  void authStorage.setTokens('access', 'refresh');
  grantAccess(MACHINE_ID);
  queryClient = new QueryClient();
  chatId = `chat-${++chatCount}`;
  useUIStore.setState({
    chatTabs: [],
    openTabs: ['agent:primary'],
    visibleLayout: [['agent:primary']],
    splitChatIds: [],
    mountedSurfaceId: null,
    handledPaneRequests: [],
  });
  useStreamStore.setState({ activeStreamMetadata: [], completedChatIds: new Set() });
  usePermissionStore.setState({ pendingRequests: new Map() });
  useMachineStore.setState({
    machines: [MACHINE_ID, OTHER_MACHINE_ID].map((id) => ({
      id,
      name: id,
      url: `https://${id}.test`,
      pairing: null,
    })),
  });
  localStreams.mockResolvedValue([]);
  machineStreams.mockResolvedValue([]);
  checkChatStatus.mockResolvedValue({ has_active_task: true });
});

describe.each(ORIGINS)('chat events from a $name origin', (origin) => {
  it('caches a created chat, refetches its lists and opens its tab', async () => {
    seedLists(origin);
    const source = await mount(origin);
    const chat = makeChat(chatId);

    source.emit(JSON.stringify({ kind: 'chat_created', chat }));

    expect(queryClient.getQueryData(queryKeys.chat(chatId))).toEqual(chat);
    expect(isInvalidated(origin.workspacesKey)).toBe(true);
    expect(useUIStore.getState().chatTabs).toEqual([chatId]);
  });

  it('renames a chat in place and refetches sub-thread lists holding it', async () => {
    origin.own(chatId);
    seedLists(origin);
    const pageKey = queryKeys.machine.chatsPage(origin.machineId, 1, false);
    queryClient.setQueryData(pageKey, { items: [makeChat(chatId)] });
    queryClient.setQueryData(queryKeys.chat(chatId), makeChat(chatId));
    queryClient.setQueryData(queryKeys.subThreads('parent'), [makeChat(chatId)]);
    const source = await mount(origin);

    source.emit(JSON.stringify({ kind: 'title_updated', chat_id: chatId, title: 'new title' }));

    expect(queryClient.getQueryData<Chat>(queryKeys.chat(chatId))?.title).toBe('new title');
    expect(isInvalidated(queryKeys.subThreads('parent'))).toBe(true);
    expect(queryClient.getQueryData<{ items: Chat[] }>(pageKey)?.items[0].title).toBe('new title');
    expect(isInvalidated(origin.chatsKey)).toBe(false);
    expect(isInvalidated(pageKey)).toBe(false);
    expect(useUIStore.getState().chatTabs).toEqual([]);
  });

  it('tracks a started stream, patches the chat and refetches around it', async () => {
    seedLists(origin);
    queryClient.setQueryData(queryKeys.chat(chatId), makeChat(chatId));
    queryClient.setQueryData(queryKeys.subThreads('parent'), []);
    const source = await mount(origin);

    source.emit(streamStarted(chatId));

    expect(useUIStore.getState().chatTabs).toEqual([chatId]);
    expect(trackedStreams()).toEqual([{ chatId, messageId: `message-${chatId}` }]);
    expect(queryClient.getQueryData<Chat>(queryKeys.chat(chatId))?.last_model_id).toBe('model-new');
    expect(isInvalidated(origin.chatsKey)).toBe(true);
    expect(isInvalidated(origin.workspacesKey)).toBe(true);
    expect(isInvalidated(queryKeys.chat(chatId))).toBe(true);
    expect(isInvalidated(queryKeys.subThreads('parent'))).toBe(true);
  });

  it('clears the archived mark on the cached parent when its sub-thread starts a turn', async () => {
    seedLists(origin);
    queryClient.setQueryData(
      queryKeys.chat('parent'),
      makeChat('parent', { archived_at: '2024-01-02T00:00:00Z' }),
    );
    const archivedPageKey = queryKeys.machine.chatsPage(origin.machineId, 1, true);
    queryClient.setQueryData(archivedPageKey, {
      items: [makeChat('parent', { archived_at: '2024-01-02T00:00:00Z' })],
    });
    const source = await mount(origin);

    source.emit(streamStarted(chatId));

    expect(queryClient.getQueryData<Chat>(queryKeys.chat('parent'))?.archived_at).toBeNull();
    expect(queryClient.getQueryData<{ items: Chat[] }>(archivedPageKey)?.items[0].archived_at).toBe(
      '2024-01-02T00:00:00Z',
    );
  });

  it.each(['chat_archived', 'chat_unarchived'] as const)(
    'refetches its chat lists and the family details on %s',
    async (kind) => {
      const rootId = `root-${chatId}`;
      getChat.mockImplementation(async (id: string) => makeChat(id, { title: 'server title' }));
      seedLists(origin);
      queryClient.setQueryData(queryKeys.chat(rootId), makeChat(rootId));
      queryClient.setQueryData(
        queryKeys.chat(chatId),
        makeChat(chatId, { parent_chat_id: rootId }),
      );
      queryClient.setQueryData(queryKeys.chat('unrelated'), makeChat('unrelated'));
      const source = await mount(origin);

      source.emit(JSON.stringify({ kind, chat_id: rootId }));

      expect(isInvalidated(origin.chatsKey)).toBe(true);
      await waitFor(() => {
        for (const id of [rootId, chatId]) {
          expect(queryClient.getQueryState(queryKeys.chat(id))).toMatchObject({
            status: 'success',
            fetchStatus: 'idle',
            data: makeChat(id, { title: 'server title' }),
          });
        }
      });
      expect(getChat.mock.calls.map(([id]) => id).sort()).toEqual([chatId, rootId].sort());
      expect(useUIStore.getState().chatTabs).toEqual([]);
    },
  );

  it('ends on the later event when an unarchive overlaps the archive fetch', async () => {
    const rootId = `root-${chatId}`;
    const archived = makeChat(rootId, { archived_at: '2024-01-02T00:00:00Z' });
    const responses: ((chat: Chat) => void)[] = [];
    getChat.mockImplementation(() => new Promise<Chat>((resolve) => responses.push(resolve)));
    seedLists(origin);
    queryClient.setQueryData(queryKeys.chat(rootId), makeChat(rootId));
    const observer = new QueryObserver(queryClient, { ...chatQuery(rootId), staleTime: Infinity });
    const statuses: string[] = [];
    const unsubscribe = observer.subscribe((result) => statuses.push(result.status));
    const source = await mount(origin);

    source.emit(JSON.stringify({ kind: 'chat_archived', chat_id: rootId }));
    await waitFor(() => expect(responses).toHaveLength(1));
    source.emit(JSON.stringify({ kind: 'chat_unarchived', chat_id: rootId }));
    await waitFor(() => expect(responses).toHaveLength(2));
    responses[0](archived);
    responses[1](makeChat(rootId));

    await waitFor(() =>
      expect(queryClient.getQueryState(queryKeys.chat(rootId))).toMatchObject({
        status: 'success',
        fetchStatus: 'idle',
        data: makeChat(rootId),
      }),
    );
    expect(statuses.every((status) => status === 'success')).toBe(true);
    unsubscribe();
  });

  it('refetches its channel list on a created channel without opening a tab', async () => {
    seedLists(origin);
    queryClient.setQueryData(origin.channelsKey, []);
    const source = await mount(origin);

    source.emit(
      JSON.stringify({ kind: 'channel_created', channel_id: 'channel-1', parent_chat_id: chatId }),
    );

    expect(isInvalidated(origin.channelsKey)).toBe(true);
    expect(isInvalidated(origin.chatsKey)).toBe(false);
    expect(useUIStore.getState().chatTabs).toEqual([]);
  });

  it('refetches lists and chats and re-registers active streams on resync', async () => {
    origin.own(chatId);
    seedLists(origin);
    queryClient.setQueryData(queryKeys.chat(chatId), makeChat(chatId));
    seedMessagePages(queryClient, chatId, [[makeMessage('m1')]]);
    const source = await mount(origin);
    origin.getActiveStreams.mockResolvedValue([
      { chat_id: chatId, message_id: 'm1', stream_id: null, last_seq: 0 },
    ]);

    source.reconnect();

    await waitFor(() => expect(trackedStreams()).toEqual([{ chatId, messageId: 'm1' }]));
    expect(isInvalidated(origin.chatsKey)).toBe(true);
    expect(isInvalidated(origin.workspacesKey)).toBe(true);
    expect(isInvalidated(queryKeys.chat(chatId))).toBe(true);
    expect(isInvalidated(queryKeys.messages(chatId))).toBe(true);
  });

  it('replaces, settles and keeps tracked streams by the state before the request', async () => {
    const [ended, restarted, late, waiting] = ['e', 'r', 'l', 'w'].map((s) => `${chatId}-${s}`);
    [ended, restarted, late, waiting].forEach(origin.own);
    const source = await mount(origin);
    const { addStreamMetadata } = useStreamStore.getState();
    for (const id of [ended, restarted, waiting]) {
      addStreamMetadata({ chatId: id, messageId: 'old', startTime: 0 });
    }
    const request = { request_id: 'r1', tool_name: 'Bash', tool_input: {}, options: [], seq: 1 };
    usePermissionStore.setState({
      pendingRequests: new Map([
        [ended, [request]],
        [waiting, [request]],
      ]),
    });
    checkChatStatus.mockImplementation(async (id: string) => ({
      has_active_task: id === restarted || id === waiting,
      pending_permissions: [],
    }));
    let answer!: (streams: { chat_id: string; message_id: string }[]) => void;
    origin.getActiveStreams.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    source.reconnect();
    addStreamMetadata({ chatId: late, messageId: 'new', startTime: 0 });
    answer([
      { chat_id: restarted, message_id: 'new' },
      { chat_id: waiting, message_id: 'old' },
    ]);

    await waitFor(() => expect([...useStreamStore.getState().completedChatIds]).toEqual([ended]));
    expect(trackedStreams()).toEqual([
      { chatId: restarted, messageId: 'new' },
      { chatId: waiting, messageId: 'old' },
      { chatId: late, messageId: 'new' },
    ]);
    expect(checkChatStatus).not.toHaveBeenCalledWith(late);
    expect(usePermissionStore.getState().pendingRequests.size).toBe(0);
  });

  it.each([
    ['an unreachable server', () => new NetworkError()],
    ['an offline machine', () => new MachineUnavailableError('machine')],
  ])('keeps a running entry when %s gives no status answer', async (_name, makeError) => {
    origin.own(chatId);
    const source = await mount(origin);
    useStreamStore.getState().addStreamMetadata({ chatId, messageId: 'm1', startTime: 0 });
    checkChatStatus.mockImplementation(() => serviceCall(() => Promise.reject(makeError())));

    source.reconnect();
    await waitFor(() => expect(checkChatStatus).toHaveBeenCalledWith(chatId));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(trackedStreams()).toEqual([{ chatId, messageId: 'm1' }]);
    expect(useStreamStore.getState().completedChatIds.size).toBe(0);
  });

  it('does not bring back a turn that ended while the request was in flight', async () => {
    origin.own(chatId);
    const source = await mount(origin);
    useStreamStore.getState().addStreamMetadata({ chatId, messageId: 'm1', startTime: 0 });
    checkChatStatus.mockResolvedValue({ has_active_task: false });
    let answer!: (streams: { chat_id: string; message_id: string }[]) => void;
    origin.getActiveStreams.mockReturnValue(new Promise((resolve) => (answer = resolve)));

    source.reconnect();
    useStreamStore.getState().removeStreamMetadata(chatId);
    answer([{ chat_id: chatId, message_id: 'm1' }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(trackedStreams()).toEqual([]);
    expect(useStreamStore.getState().completedChatIds.size).toBe(0);
  });

  it('reads messages on a wake as soon as the token is valid, without waiting for the feed', async () => {
    origin.own(chatId);
    let renewToken!: (token: string) => void;
    vi.spyOn(getMachineClient(origin.machineId), 'getValidToken').mockReturnValue(
      new Promise((resolve) => (renewToken = resolve)),
    );
    const readMessages = vi.fn().mockResolvedValue('messages');
    observeMessages(readMessages);
    const source = await mount(origin);
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(1));

    source.stalled = true;
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(readMessages).toHaveBeenCalledTimes(1);

    renewToken('access');
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(2));
  });

  it('keeps the answer of the wake read and reads again once the feed is open', async () => {
    origin.own(chatId);
    vi.spyOn(getMachineClient(origin.machineId), 'getValidToken').mockResolvedValue('access');
    let answerWake!: (messages: string) => void;
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce('before')
      .mockReturnValueOnce(new Promise((resolve) => (answerWake = resolve)))
      .mockReturnValue(new Promise(() => {}));
    observeMessages(readMessages);
    const source = await mount(origin);
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(1));

    source.stalled = true;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(2));
    source.onopen?.();
    answerWake('during the wake');

    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(3));
    expect(queryClient.getQueryData(queryKeys.messages(chatId))).toMatchObject({
      pages: ['during the wake'],
    });
  });

  it('drops the read deferred behind a wake read once the subscription ends', async () => {
    origin.own(chatId);
    vi.spyOn(getMachineClient(origin.machineId), 'getValidToken').mockResolvedValue('access');
    let answerWake!: (messages: string) => void;
    const readMessages = vi
      .fn()
      .mockResolvedValueOnce('before')
      .mockReturnValueOnce(new Promise((resolve) => (answerWake = resolve)))
      .mockResolvedValue('after');
    observeMessages(readMessages);
    const source = await mount(origin);
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(1));

    source.stalled = true;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(2));
    source.onopen?.();
    cleanup();
    answerWake('during the wake');
    await settle();

    expect(readMessages).toHaveBeenCalledTimes(2);
  });

  it('drops the read deferred behind a wake read that a later wake replaced', async () => {
    const nextChatId = `${chatId}-next`;
    [chatId, nextChatId].forEach(origin.own);
    vi.spyOn(getMachineClient(origin.machineId), 'getValidToken').mockResolvedValue('access');
    seedMessagePages(queryClient, chatId, [[makeMessage('m1')]]);
    seedMessagePages(queryClient, nextChatId, [[makeMessage('m2')]]);
    let answerWake!: (messages: string) => void;
    const readFirst = vi.fn().mockReturnValue(new Promise((resolve) => (answerWake = resolve)));
    const readNext = vi.fn().mockReturnValue(new Promise(() => {}));
    const leaveFirst = observeMessages(readFirst, chatId, Infinity);
    const source = await mount(origin);

    source.stalled = true;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(readFirst).toHaveBeenCalledTimes(1));
    source.onopen?.();
    leaveFirst();
    observeMessages(readNext, nextChatId, Infinity);
    await settle();
    readNext.mockClear();
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(readNext).toHaveBeenCalledTimes(1));
    answerWake('during the first wake');
    await settle();

    expect(readNext).toHaveBeenCalledTimes(1);
  });

  it('reads no messages after the renewal on a wake was refused', async () => {
    origin.own(chatId);
    const client = getMachineClient(origin.machineId);
    vi.spyOn(client, 'getValidToken').mockResolvedValue(null);
    vi.spyOn(client, 'getToken').mockReturnValue(null);
    const readMessages = vi.fn().mockResolvedValue('messages');
    observeMessages(readMessages);
    const source = await mount(origin);
    await waitFor(() => expect(readMessages).toHaveBeenCalledTimes(1));

    source.stalled = true;
    window.dispatchEvent(new Event('online'));
    await settle();
    source.onopen?.();
    await settle();

    expect(readMessages).toHaveBeenCalledTimes(1);
  });

  it('reads a chat with several loaded pages at feed open, not on the wake', async () => {
    const longChatId = `${chatId}-long`;
    [chatId, longChatId].forEach(origin.own);
    vi.spyOn(getMachineClient(origin.machineId), 'getValidToken').mockResolvedValue('access');
    seedMessagePages(queryClient, chatId, [[makeMessage('m1')]]);
    seedMessagePages(queryClient, longChatId, [[makeMessage('m3')], [makeMessage('m2')]]);
    const readShort = vi.fn().mockReturnValue(new Promise(() => {}));
    const readLong = vi.fn().mockResolvedValue('messages');
    observeMessages(readShort, chatId, Infinity);
    observeMessages(readLong, longChatId, Infinity);
    const source = await mount(origin);

    source.stalled = true;
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(readShort).toHaveBeenCalledTimes(1));
    await settle();
    expect(readLong).not.toHaveBeenCalled();

    source.onopen?.();
    await waitFor(() => expect(readLong).toHaveBeenCalledTimes(2));
    expect(readShort).toHaveBeenCalledTimes(1);
  });

  it('requests the active streams once per wake', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const now = vi.spyOn(Date, 'now');
    const source = await mount(origin);
    source.onopen?.();
    origin.getActiveStreams.mockClear();
    origin.createSource.mockClear();

    now.mockReturnValue(0);
    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    now.mockReturnValue(6000);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('online'));
    await waitFor(() => expect(origin.createSource).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    source.onopen?.();
    source.onopen?.();

    expect(origin.getActiveStreams).toHaveBeenCalledTimes(1);
  });

  it('adds an attachment once to a cached message and keeps a pending invalidation', async () => {
    origin.own(chatId);
    const untouched = makeMessage('m2');
    seedMessagePages(queryClient, chatId, [[untouched], [makeMessage('m1')]]);
    await queryClient.invalidateQueries({ queryKey: queryKeys.messages(chatId) });
    const source = await mount(origin);
    const attachment: MessageAttachment = {
      id: 'a1',
      message_id: 'm1',
      file_url: '/api/v1/attachments/a1/preview',
      file_type: 'audio',
      filename: 'reply.mp3',
      created_at: '2024-01-01T00:00:00Z',
    };
    const event = JSON.stringify({
      kind: 'message_attachment_added',
      chat_id: chatId,
      message_id: 'm1',
      attachment,
    });

    source.emit(event);
    source.emit(event);

    const pages = readMessagePages(queryClient, chatId);
    expect(pages?.[1][0].attachments).toEqual([attachment]);
    expect(pages?.[0][0]).toBe(untouched);
    expect(isInvalidated(queryKeys.messages(chatId))).toBe(true);
    expect(useUIStore.getState().chatTabs).toEqual([]);
  });

  it('refetches only the updated workspace resources, live in a mounted observer', async () => {
    const resourcesKey = queryKeys.machine.workspaceResources(origin.machineId, 'w1');
    const otherWorkspaceKey = queryKeys.machine.workspaceResources(origin.machineId, 'w2');
    const otherMachineKey = queryKeys.machine.workspaceResources(origin.otherMachineId, 'w1');
    queryClient.setQueryData(otherWorkspaceKey, {});
    queryClient.setQueryData(otherMachineKey, {});
    const fetchResources = vi.fn().mockResolvedValue({ builtin_slash_commands: {} });
    renderHook(() => useQuery({ queryKey: resourcesKey, queryFn: fetchResources }), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: queryClient }, children),
    });
    await waitFor(() => expect(fetchResources).toHaveBeenCalledTimes(1));
    const source = await mount(origin);

    source.emit(
      JSON.stringify({ kind: 'slash_commands_updated', workspace_id: 'w1', agent_kind: 'codex' }),
    );

    await waitFor(() => expect(fetchResources).toHaveBeenCalledTimes(2));
    expect(isInvalidated(otherWorkspaceKey)).toBe(false);
    expect(isInvalidated(otherMachineKey)).toBe(false);
    expect(useUIStore.getState().chatTabs).toEqual([]);
  });

  it("refetches its own machine's resources on resync and not another machine's", async () => {
    const resourcesKey = queryKeys.machine.workspaceResources(origin.machineId, 'w1');
    const otherMachineKey = queryKeys.machine.workspaceResources(origin.otherMachineId, 'w1');
    queryClient.setQueryData(resourcesKey, {});
    queryClient.setQueryData(otherMachineKey, {});
    const source = await mount(origin);

    source.reconnect();

    await waitFor(() => expect(isInvalidated(resourcesKey)).toBe(true));
    expect(isInvalidated(otherMachineKey)).toBe(false);
  });

  it('reveals the browser beside a mounted chat it owns', async () => {
    origin.own(chatId);
    useUIStore.getState().setMountedSurface(chatId);
    const source = await mount(origin);

    source.emit(paneRequested(chatId));

    expect(useUIStore.getState().visibleLayout).toEqual([['agent:primary', 'browser']]);
    expect(useUIStore.getState().chatTabs).toEqual([]);
  });

  it('logs and ignores malformed JSON', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const source = await mount(origin);

    source.emit('{not json');

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining(`[${origin.logContext}] Malformed chat event`),
      expect.any(SyntaxError),
    );
    expect(useUIStore.getState().chatTabs).toEqual([]);
    expect(trackedStreams()).toEqual([]);
  });
});

describe('chat events from the local origin', () => {
  it('removes the saved copies of an archived chat and of its sub-thread, neither cached', async () => {
    vi.spyOn(platform, 'isMobileApp').mockReturnValue(true);
    getSubThreads.mockResolvedValue([makeChat('child')]);
    savedChatsStorage.write(
      ['uncached', 'child', 'other'].map((id) => ({ id, savedAt: Date.now(), items: [] })),
    );
    const source = await mount(ORIGINS[0]);
    source.emit(JSON.stringify({ kind: 'chat_archived', chat_id: 'uncached' }));
    await waitFor(() => expect(savedChatsStorage.read().map(({ id }) => id)).toEqual(['other']));
    savedChatsStorage.clear();
    vi.mocked(platform.isMobileApp).mockRestore();
  });
});

describe('chat events from a remote origin', () => {
  const remote = ORIGINS[1];

  it('keeps the saved copies and asks for no sub-threads when a chat is archived', async () => {
    vi.spyOn(platform, 'isMobileApp').mockReturnValue(true);
    savedChatsStorage.write([{ id: 'other', savedAt: Date.now(), items: [] }]);
    assignChatsToMachine(MACHINE_ID, [chatId]);
    const source = await mount(remote);
    source.emit(JSON.stringify({ kind: 'chat_archived', chat_id: chatId }));
    expect(savedChatsStorage.read().map(({ id }) => id)).toEqual(['other']);
    expect(getSubThreads).not.toHaveBeenCalled();
    savedChatsStorage.clear();
    vi.mocked(platform.isMobileApp).mockRestore();
  });

  it('ignores events and resynced streams for a chat another machine owns', async () => {
    assignChatsToMachine(OTHER_MACHINE_ID, [chatId]);
    seedLists(remote);
    queryClient.setQueryData(queryKeys.chat(chatId), makeChat(chatId));
    const source = await mount(remote);
    machineStreams.mockResolvedValue([
      { chat_id: chatId, message_id: 'm1', stream_id: null, last_seq: 0 },
    ]);

    source.emit(JSON.stringify({ kind: 'chat_created', chat: makeChat(chatId, { title: 'x' }) }));
    source.emit(JSON.stringify({ kind: 'title_updated', chat_id: chatId, title: 'new title' }));
    source.emit(streamStarted(chatId));

    expect(queryClient.getQueryData(queryKeys.chat(chatId))).toEqual(makeChat(chatId));
    expect(isInvalidated(remote.chatsKey)).toBe(false);
    expect(useUIStore.getState().chatTabs).toEqual([]);

    source.reconnect();

    await waitFor(() => expect(isInvalidated(remote.chatsKey)).toBe(true));
    await waitFor(() => expect(machineStreams).toHaveBeenCalledTimes(1));
    expect(trackedStreams()).toEqual([]);
  });

  it("refetches its machine's messages when sync restarts after an outage, not on first start", async () => {
    const machineId = `restarted-${chatCount}`;
    const localChatId = `local-${chatCount}`;
    useMachineStore.setState({
      machines: [{ id: machineId, name: machineId, url: 'https://restarted.test', pairing: null }],
    });
    grantAccess(machineId);
    assignChatsToMachine(machineId, [chatId]);
    seedMessagePages(queryClient, chatId, [[makeMessage('m1')]]);
    seedMessagePages(queryClient, localChatId, [[makeMessage('m2')]]);
    const origin = { ...remote, useSync: () => useRemoteMachineSync(machineId) };

    const first = await mount(origin);
    first.onopen?.();
    expect(isInvalidated(queryKeys.messages(chatId))).toBe(false);

    cleanup();
    machineStreams.mockClear();
    const second = await mount(origin);
    second.onopen?.();
    expect(machineStreams).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(isInvalidated(queryKeys.messages(chatId))).toBe(true));
    expect(isInvalidated(queryKeys.messages(localChatId))).toBe(false);
  });

  it('drops a pane request for a chat another machine owns', async () => {
    assignChatsToMachine(OTHER_MACHINE_ID, [chatId]);
    useUIStore.getState().setMountedSurface(chatId);
    const source = await mount(remote);

    source.emit(paneRequested(chatId));

    expect(useUIStore.getState().visibleLayout).toEqual([['agent:primary']]);
  });

  it("claims a channel member's pane request by the channel's machine", async () => {
    const channelId = `channel-${chatCount}`;
    assignChannelsToMachine(MACHINE_ID, [{ id: channelId, members: [] }]);
    const ui = useUIStore.getState();
    ui.setMountedSurface(channelId);
    const source = await mount(remote);

    source.emit(paneRequested(chatId, channelId));

    expect(useUIStore.getState().visibleLayout).toEqual([['agent:primary', 'browser']]);

    forgetChannelOrigin(channelId);
    assignChannelsToMachine(OTHER_MACHINE_ID, [{ id: channelId, members: [] }]);
    ui.removeTab('browser');
    ui.setMountedSurface(null);
    ui.setMountedSurface(channelId);
    source.emit(paneRequested(chatId, channelId));

    expect(useUIStore.getState().visibleLayout).toEqual([['agent:primary']]);
  });
});

describe('backend chat event fixture', () => {
  const local = ORIGINS[0];

  it('has an entry for exactly the kinds in the ChatEvent union', () => {
    expect([...new Set(FIXTURE_EVENTS.map((event) => event.kind))].sort()).toEqual(
      Object.keys(CHAT_EVENT_KEYS).sort(),
    );
  });

  it.each(FIXTURE_EVENTS)('carries exactly the keys of a $kind event', (event) => {
    expect(Object.keys(event)).toEqual(Object.keys(CHAT_EVENT_KEYS[event.kind]));
  });

  it.each(FIXTURE_EVENTS)('applies a $kind fixture event', async (event) => {
    seedLists(local);
    queryClient.setQueryData(local.channelsKey, []);
    const eventChatId =
      event.kind === 'chat_created' ? event.chat.id : 'chat_id' in event ? event.chat_id : null;
    if (event.kind === 'title_updated') {
      queryClient.setQueryData(queryKeys.chat(event.chat_id), makeChat(event.chat_id));
    }
    if (event.kind === 'channel_renamed') {
      queryClient.setQueryData(queryKeys.channel(event.channel_id), {});
    }
    if (event.kind === 'slash_commands_updated') {
      queryClient.setQueryData(
        queryKeys.machine.workspaceResources(LOCAL_MACHINE_ID, event.workspace_id),
        {},
      );
    }
    const source = await mount(local);

    source.emit(JSON.stringify(event));

    expect(useUIStore.getState().chatTabs).toEqual(OPENS_TAB[event.kind] ? [eventChatId] : []);
    switch (event.kind) {
      case 'chat_created':
        expect(queryClient.getQueryData(queryKeys.chat(event.chat.id))).toEqual(event.chat);
        break;
      case 'stream_started':
        expect(trackedStreams()).toEqual([{ chatId: event.chat_id, messageId: event.message_id }]);
        break;
      case 'title_updated':
        expect(queryClient.getQueryData<Chat>(queryKeys.chat(event.chat_id))?.title).toBe(
          event.title,
        );
        break;
      case 'channel_created':
        expect(isInvalidated(local.channelsKey)).toBe(true);
        break;
      case 'channel_renamed':
        expect(isInvalidated(local.channelsKey)).toBe(true);
        expect(isInvalidated(queryKeys.channel(event.channel_id))).toBe(true);
        break;
      case 'slash_commands_updated':
        expect(
          isInvalidated(queryKeys.machine.workspaceResources(LOCAL_MACHINE_ID, event.workspace_id)),
        ).toBe(true);
        break;
      case 'pane_requested':
        expect(useUIStore.getState().visibleLayout).toEqual([['agent:primary']]);
        break;
      case 'chat_archived':
      case 'chat_unarchived':
        expect(isInvalidated(local.chatsKey)).toBe(true);
        break;
    }
  });

  it('ignores an unknown kind', async () => {
    seedLists(local);
    queryClient.setQueryData(local.channelsKey, []);
    queryClient.setQueryData(queryKeys.chat(chatId), makeChat(chatId));
    const source = await mount(local);

    expect(() =>
      source.emit(JSON.stringify({ kind: 'chat_future', chat_id: chatId, title: 'x' })),
    ).not.toThrow();

    expect(queryClient.getQueryData(queryKeys.chat(chatId))).toEqual(makeChat(chatId));
    expect(isInvalidated(local.chatsKey)).toBe(false);
    expect(isInvalidated(local.channelsKey)).toBe(false);
    expect(useUIStore.getState().chatTabs).toEqual([]);
    expect(trackedStreams()).toEqual([]);
  });
});
