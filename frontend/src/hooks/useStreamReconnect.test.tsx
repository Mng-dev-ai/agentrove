// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import type { ElicitationRequest, Message } from '@/types/chat.types';

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const { checkChatStatus } = vi.hoisted(() => ({ checkChatStatus: vi.fn() }));

vi.mock('@/services/chatService', () => ({ chatService: { checkChatStatus } }));

import { useStreamReconnect } from './useStreamReconnect';
import { assignChatsToMachine } from '@/store/machineOrigin';
import { useMachineStore } from '@/store/machineStore';
import { useElicitationStore } from '@/store/elicitationStore';
import { authStorage } from '@/utils/storage';

const elicitation = (id: string): ElicitationRequest => ({
  request_id: id,
  message: id,
  tool_call_id: null,
  requested_schema: { type: 'object', properties: {} },
});

const params = {
  chatId: 'c1',
  fetchedMessages: [],
  hasFetchedMessages: true,
  isInitialLoading: false,
  streamState: 'idle' as const,
  currentMessageId: null,
  wasAborted: false,
  selectedModelId: 'm1',
  setStreamState: vi.fn(),
  setCurrentMessageId: vi.fn(),
  setMessages: vi.fn(),
  addMessageToCache: vi.fn(),
  replayStream: vi.fn().mockResolvedValue('s1'),
};

const pendingIds = () =>
  (useElicitationStore.getState().pendingRequests.get('c1') ?? []).map((r) => r.request_id);

async function enterChat() {
  renderHook(() => useStreamReconnect(params), { wrapper });
  await vi.advanceTimersByTimeAsync(100);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  void authStorage.setTokens('access', 'refresh');
  useElicitationStore.setState({ pendingRequests: new Map([['c1', [elicitation('stale')]]]) });
  checkChatStatus.mockResolvedValue({ has_active_task: false, pending_elicitations: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useStreamReconnect elicitation hydration', () => {
  it('reconciles the queue with the status snapshot on chat entry', async () => {
    checkChatStatus.mockResolvedValue({
      has_active_task: false,
      pending_elicitations: [elicitation('elicit-1')],
    });

    await enterChat();

    expect(pendingIds()).toEqual(['elicit-1']);
  });

  it('reconciles even when there is no active task to resume', async () => {
    await enterChat();

    expect(pendingIds()).toEqual([]);
    expect(params.replayStream).not.toHaveBeenCalled();
  });

  it('leaves the queue alone when the server omits the field', async () => {
    checkChatStatus.mockResolvedValue({ has_active_task: false });

    await enterChat();

    expect(pendingIds()).toEqual(['stale']);
  });
});

it('refetches the messages once when the last reply is still in progress but no task is', async () => {
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
  const reply = { id: 'm1', role: 'assistant', stream_status: 'in_progress' } as Message;
  const props = { ...params, fetchedMessages: [reply] };
  const { rerender } = renderHook(useStreamReconnect, { initialProps: props, wrapper });
  await vi.advanceTimersByTimeAsync(100);
  expect(invalidate.mock.calls).toEqual([[{ queryKey: queryKeys.messages('c1') }]]);

  rerender({ ...props, replayStream: vi.fn() });
  await vi.advanceTimersByTimeAsync(100);
  expect(checkChatStatus).toHaveBeenCalledTimes(2);
  expect(invalidate).toHaveBeenCalledTimes(1);
});

describe('a check that got no answer', () => {
  const setServer = (state: 'unreachable' | 'reachable') =>
    act(async () => {
      if (state === 'reachable') {
        queryClient.setQueryData([queryKeys.auth.user], { id: 'a' });
      } else {
        await queryClient.prefetchQuery({
          queryKey: [queryKeys.auth.user],
          queryFn: () => Promise.reject(new Error('unreachable')),
          retry: false,
          staleTime: 0,
        });
      }
      await vi.advanceTimersByTimeAsync(200);
    });

  afterEach(() => queryClient.clear());

  it.each(['failed', 'pending'])(
    'is sent once more when the server is back while it is %s',
    async (check) => {
      await setServer('unreachable');
      if (check === 'failed') checkChatStatus.mockRejectedValue(new Error('timed out'));
      else checkChatStatus.mockReturnValue(new Promise(() => {}));
      const { result } = renderHook(() => useStreamReconnect(params), { wrapper });
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(checkChatStatus).toHaveBeenCalledTimes(1);
      expect(result.current.checkFailed).toBe(check === 'failed');

      checkChatStatus.mockRejectedValue(new Error('timed out'));
      await setServer('reachable');
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(checkChatStatus).toHaveBeenCalledTimes(2);
      expect(result.current.checkFailed).toBe(true);
    },
  );

  it('is not repeated when the server is back after an answer', async () => {
    await setServer('unreachable');
    renderHook(() => useStreamReconnect(params), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await setServer('reachable');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(checkChatStatus).toHaveBeenCalledTimes(1);
  });

  it('stays with its Retry when the server that is back does not hold the chat', async () => {
    useMachineStore
      .getState()
      .addMachine({ id: 'vps', name: 'vps', url: 'https://vps.ts.net', pairing: null });
    assignChatsToMachine('vps', ['remote-chat']);
    await setServer('unreachable');
    checkChatStatus.mockRejectedValue(new Error('timed out'));
    const remote = { ...params, chatId: 'remote-chat' };
    const { result } = renderHook(() => useStreamReconnect(remote), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    await setServer('reachable');
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(result.current.checkFailed).toBe(true);
    expect(checkChatStatus).toHaveBeenCalledTimes(1);
  });
});
