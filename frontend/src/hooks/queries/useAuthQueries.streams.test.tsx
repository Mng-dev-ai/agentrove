// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useLoginMutation, useLogoutMutation } from '@/hooks/queries/useAuthQueries';
import { useGlobalStream } from '@/hooks/useGlobalStream';
import { useStreamCallbacks } from '@/hooks/useStreamCallbacks';
import { apiClient } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { channelService } from '@/services/channelService';
import { chatService } from '@/services/chatService';
import { syncChatStatus } from '@/services/chatStatusSync';
import { streamService } from '@/services/streamService';
import { useChannelStore } from '@/store/channelStore';
import { useElicitationStore } from '@/store/elicitationStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import type { Channel } from '@/types/channel.types';
import type { ChatStatusResponse } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { StreamEnvelope } from '@/types/stream.types';
import { startChatTurn } from '@/utils/chatTurn';
import { authStorage } from '@/utils/storage';

const { FakeEventSource } = vi.hoisted(() => {
  class FakeEventSource extends EventTarget {
    static instances: FakeEventSource[] = [];
    closed = false;

    constructor() {
      super();
      FakeEventSource.instances.push(this);
    }

    close() {
      this.closed = true;
    }
  }
  return { FakeEventSource };
});

vi.mock('@/services/authEventSource', () => ({ AuthEventSource: FakeEventSource }));

const showNotification = vi.fn();
// Long enough for the signed-out settings fetch to retry and fall back to "enabled".
const settle = () => act(() => vi.advanceTimersByTimeAsync(5_000));

const complete: StreamEnvelope = {
  chatId: 'c1',
  messageId: 'a1',
  streamId: 's1',
  seq: 1,
  kind: 'complete',
  payload: {
    status: 'completed',
    duration_ms: null,
    notification: { title: 'Task completed', body: 'The secret reply.' },
  },
};

function wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <ChatProvider chatId="c1">{children}</ChatProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function renderSession() {
  return renderHook(
    () => ({
      login: useLoginMutation(),
      logout: useLogoutMutation(),
      callbacks: useStreamCallbacks({
        messages: [],
        chatId: 'c1',
        currentChat: undefined,
        queryClient,
        setMessages: vi.fn(),
        setStreamState: vi.fn(),
        setCurrentMessageId: vi.fn(),
        pendingStopRef: { current: new Set() },
        currentMessageIdRef: { current: 'a1' },
        streamStateRef: { current: 'streaming' },
      }),
    }),
    { wrapper },
  ).result;
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(apiClient, 'getValidToken').mockResolvedValue('access');
  vi.stubGlobal(
    'Notification',
    class {
      static permission = 'granted';
      constructor(title: string, options: NotificationOptions) {
        showNotification(title, options.body);
      }
    },
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async (url: string) => new Response(null, { status: url.endsWith('/logout') ? 204 : 401 }),
    ),
  );
  window.history.replaceState({}, '', '/login');
  showNotification.mockClear();
  FakeEventSource.instances = [];
  await authStorage.setTokens('access', 'refresh');
  queryClient.setQueryData(queryKeys.machine.settings(LOCAL_MACHINE_ID), {
    notifications_enabled: false,
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('shows no notification when a turn running at sign-out completes', async () => {
  const session = renderSession();
  await act(() => session.current.callbacks.replayStream('a1'));
  await settle();
  const [feed] = FakeEventSource.instances;

  await act(() => session.current.logout.mutateAsync());
  feed.dispatchEvent(new MessageEvent('stream', { data: JSON.stringify(complete) }));
  await settle();

  expect(showNotification.mock.calls).toEqual([]);
});

it('shows no notification for a turn that completes just before sign-out while settings load', async () => {
  const session = renderSession();
  await act(() => session.current.callbacks.replayStream('a1'));
  await settle();
  queryClient.removeQueries({ queryKey: queryKeys.machine.settings(LOCAL_MACHINE_ID) });
  vi.mocked(fetch).mockImplementation((url) =>
    String(url).endsWith('/logout')
      ? Promise.resolve(new Response(null, { status: 204 }))
      : new Promise(() => {}),
  );

  FakeEventSource.instances[0].dispatchEvent(
    new MessageEvent('stream', { data: JSON.stringify(complete) }),
  );
  expect(queryClient.isFetching({ queryKey: queryKeys.machine.settings(LOCAL_MACHINE_ID) })).toBe(
    1,
  );
  await act(() => session.current.logout.mutateAsync());
  await settle();

  expect(showNotification.mock.calls).toEqual([]);
});

it('still notifies a signed-in user whose settings fail to load', async () => {
  const session = renderSession();
  await act(() => session.current.callbacks.replayStream('a1'));
  await settle();
  queryClient.removeQueries({ queryKey: queryKeys.machine.settings(LOCAL_MACHINE_ID) });
  vi.mocked(fetch).mockRejectedValue(new TypeError('Failed to fetch'));

  FakeEventSource.instances[0].dispatchEvent(
    new MessageEvent('stream', { data: JSON.stringify(complete) }),
  );
  await settle();

  expect(showNotification.mock.calls).toEqual([['Task completed', 'The secret reply.']]);
});

it('closes the feed and forgets every stream and Done badge on sign-out', async () => {
  const onComplete = vi.fn();
  await streamService.replayStream({ chatId: 'c1', messageId: 'a1', onComplete });
  await settle();
  const [feed] = FakeEventSource.instances;
  const stream = useStreamStore.getState().getStreamByChat('c1')!;
  useStreamStore.getState().addStreamMetadata({ chatId: 'c2', messageId: 'b1', startTime: 0 });
  useStreamStore.getState().markCompleted('c3');
  useChannelStore.setState({ completedChannelIds: new Set(['ch1']) });
  usePermissionStore.getState().enqueuePermissionRequest('c1', {
    request_id: 'p1',
    tool_name: 'Bash',
    tool_input: {},
    options: [],
    seq: 1,
  });
  useElicitationStore.getState().enqueueElicitationRequest('c1', {
    request_id: 'e1',
    message: 'Which branch?',
    tool_call_id: null,
    requested_schema: {},
  });
  const session = renderSession();

  await act(() => session.current.logout.mutateAsync());

  expect(feed.closed).toBe(true);
  expect(stream.callbacks).toBeUndefined();
  expect(useStreamStore.getState()).toMatchObject({
    activeStreams: new Map(),
    streamIdByChatMessage: new Map(),
    activeStreamMetadata: [],
    completedChatIds: new Set(),
  });
  expect(usePermissionStore.getState().pendingRequests.size).toBe(0);
  expect(useElicitationStore.getState().pendingRequests.size).toBe(0);
  expect(useChannelStore.getState().completedChannelIds.size).toBe(0);
  feed.dispatchEvent(new MessageEvent('stream', { data: JSON.stringify(complete) }));
  expect(onComplete).not.toHaveBeenCalled();
});

it('does not register a turn whose start is answered after sign-out', async () => {
  type Started = Awaited<ReturnType<typeof chatService.createCompletion>>;
  let answer: (started: Started) => void = () => {};
  vi.spyOn(chatService, 'createCompletion').mockReturnValue(
    new Promise((resolve) => (answer = resolve)),
  );
  const start = streamService.startStream({
    chatId: 'c1',
    request: {
      prompt: 'Hi',
      model_id: 'm1',
      permission_mode: 'default',
      selected_persona_name: '',
    },
  });
  const session = renderSession();

  await act(() => session.current.logout.mutateAsync());
  answer({ messageId: 'a1', checkpointId: null, worktreeCwd: null, alreadyStarted: false });
  await start;
  await settle();

  expect(useStreamStore.getState().activeStreamMetadata).toEqual([]);
  expect(FakeEventSource.instances).toEqual([]);
});

it('replays past the checkpoint after signing in again what the ended session had seen', async () => {
  const onEnvelope = vi.fn();
  const deliver = (feed: EventTarget, seqs: number[]) =>
    seqs.forEach((seq) =>
      feed.dispatchEvent(
        new MessageEvent('stream', {
          data: JSON.stringify({
            ...complete,
            seq,
            kind: 'assistant_text',
            payload: { text: `${seq}` },
          }),
        }),
      ),
    );
  const session = renderSession();
  await streamService.replayStream({ chatId: 'c1', messageId: 'a1', onEnvelope });
  await settle();
  deliver(FakeEventSource.instances[0], [1, 2, 3, 4, 5]);
  await act(() => session.current.logout.mutateAsync());
  await authStorage.setTokens('access', 'refresh');
  onEnvelope.mockClear();

  await streamService.replayStream({ chatId: 'c1', messageId: 'a1', afterSeq: 3, onEnvelope });
  await settle();
  deliver(FakeEventSource.instances[1], [4, 5, 6]);

  expect(onEnvelope.mock.calls.map(([envelope]) => envelope.seq)).toEqual([4, 5, 6]);
});

it('gives no Done badge for a channel that was busy before the next sign-in', async () => {
  const activity = (version: number, memberIds: string[]) => ({
    epoch: 'e1',
    version,
    member_ids: memberIds,
    waiting_member_ids: [],
    retrying_member_ids: [],
  });
  const session = renderSession();
  useChannelStore.getState().syncActivity('ch1', activity(1, ['m1']));

  await act(() => session.current.logout.mutateAsync());
  expect(useChannelStore.getState().activity).toEqual({});
  useChannelStore.getState().syncActivity('ch1', activity(2, ['m1']));
  vi.mocked(fetch).mockImplementation(async (url) =>
    String(url).endsWith('/login')
      ? Response.json({ access_token: 'access', refresh_token: 'refresh' })
      : Response.json([
          { id: 'ch1', members: [], activity: activity(3, []) } as unknown as Channel,
        ]),
  );
  await act(() => session.current.login.mutateAsync({ username: 'ada', password: 'password' }));
  await channelService.listChannels(LOCAL_MACHINE_ID);

  expect(useChannelStore.getState().activity.ch1.version).toBe(3);
  expect(useChannelStore.getState().completedChannelIds.size).toBe(0);
});

it('does not track a background turn whose start is answered after sign-out', async () => {
  let answer: (started: { messageId: string }) => void = () => {};
  vi.spyOn(chatService, 'startCompletion').mockReturnValue(
    new Promise((resolve) => (answer = resolve)),
  );
  vi.spyOn(chatService, 'checkChatStatus').mockResolvedValue({ has_active_task: false });
  const start = startChatTurn({
    chat_id: 'side1',
    prompt: 'Hi',
    model_id: 'm1',
    permission_mode: 'default',
    thinking_mode: 'default',
    selected_persona_name: '',
  });
  const session = renderSession();
  renderHook(() => useGlobalStream());

  await act(() => session.current.logout.mutateAsync());
  answer({ messageId: 'a1' });
  await start;
  expect(useStreamStore.getState().activeStreamMetadata).toEqual([]);
  await settle();

  expect(useStreamStore.getState().completedChatIds.size).toBe(0);
});

it('returns a status answered after sign-out without restoring its prompts', async () => {
  const status: ChatStatusResponse = {
    has_active_task: true,
    pending_permissions: [
      { request_id: 'p1', tool_name: 'Bash', tool_input: {}, options: [], seq: 1 },
    ],
    pending_elicitations: [
      { request_id: 'e1', message: 'Which?', tool_call_id: null, requested_schema: {} },
    ],
  };
  let answer: (status: ChatStatusResponse) => void = () => {};
  vi.spyOn(chatService, 'checkChatStatus').mockReturnValue(
    new Promise((resolve) => (answer = resolve)),
  );
  const session = renderSession();
  const synced = syncChatStatus('c1', () => true);

  await act(() => session.current.logout.mutateAsync());
  answer(status);

  expect(await synced).toBe(status);
  expect(usePermissionStore.getState().pendingRequests.size).toBe(0);
  expect(useElicitationStore.getState().pendingRequests.size).toBe(0);
});
