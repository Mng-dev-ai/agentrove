// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import { ServiceError } from '@/types/errors.types';
import { authStorage } from '@/utils/storage';
import { useGlobalStream } from './useGlobalStream';

const { checkChatStatus } = vi.hoisted(() => ({ checkChatStatus: vi.fn() }));

vi.mock('@/services/chatService', () => ({ chatService: { checkChatStatus } }));
vi.mock('@/utils/logger', () => ({ logger: { error: vi.fn() } }));

const INITIAL_PRUNE_MS = 500;
const PRUNE_INTERVAL_MS = 5000;

const track = (chatId: string) =>
  useStreamStore.getState().addStreamMetadata({ chatId, messageId: `${chatId}-msg`, startTime: 0 });

const trackedChats = () => useStreamStore.getState().activeStreamMetadata.map((m) => m.chatId);
const completed = () => useStreamStore.getState().completedChatIds;

beforeEach(() => {
  vi.useFakeTimers();
  checkChatStatus.mockReset();
  void authStorage.setTokens('access', 'refresh');
  useStreamStore.setState({
    activeStreams: new Map(),
    streamIdByChatMessage: new Map(),
    activeStreamMetadata: [],
    completedChatIds: new Set(),
  });
  usePermissionStore.setState({ pendingRequests: new Map() });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useGlobalStream', () => {
  it('prunes settled orphan streams with a Done badge and keeps ones still running', async () => {
    track('settled');
    track('running');
    checkChatStatus.mockImplementation(async (chatId: string) => ({
      has_active_task: chatId === 'running',
    }));

    renderHook(() => useGlobalStream());
    await vi.advanceTimersByTimeAsync(INITIAL_PRUNE_MS);

    expect(trackedChats()).toEqual(['running']);
    expect([...completed()]).toEqual(['settled']);
  });

  it('never probes or prunes a chat with a live foreground stream', async () => {
    track('live');
    useStreamStore.getState().addStream({
      id: 's1',
      chatId: 'live',
      messageId: 'live-msg',
      startTime: 0,
      isActive: true,
    });

    renderHook(() => useGlobalStream());
    await vi.advanceTimersByTimeAsync(INITIAL_PRUNE_MS);

    expect(checkChatStatus).not.toHaveBeenCalled();
    expect(trackedChats()).toEqual(['live']);
  });

  it('keeps a chat whose foreground stream attached while the status probe was in flight', async () => {
    track('racing');
    checkChatStatus.mockImplementation(async () => {
      useStreamStore.getState().addStream({
        id: 's1',
        chatId: 'racing',
        messageId: 'racing-msg',
        startTime: 0,
        isActive: true,
      });
      return { has_active_task: false };
    });

    renderHook(() => useGlobalStream());
    await vi.advanceTimersByTimeAsync(INITIAL_PRUNE_MS);

    expect(trackedChats()).toEqual(['racing']);
    expect(useStreamStore.getState().getStreamByChat('racing')?.isActive).toBe(true);
  });

  it('prunes without a Done badge when the status probe fails', async () => {
    track('unknown');
    checkChatStatus.mockRejectedValue(new ServiceError('denied', 'API_ERROR', undefined, 403));

    renderHook(() => useGlobalStream());
    await vi.advanceTimersByTimeAsync(INITIAL_PRUNE_MS);

    expect(trackedChats()).toEqual([]);
    expect(completed().size).toBe(0);
  });

  it('records the pending approval of a background turn so the sidebar shows it as blocked', async () => {
    track('waiting');
    const request = { request_id: 'r1', tool_name: 'Bash', tool_input: {}, options: [], seq: 1 };
    checkChatStatus.mockResolvedValue({ has_active_task: true, pending_permissions: [request] });

    renderHook(() => useGlobalStream());
    await vi.advanceTimersByTimeAsync(INITIAL_PRUNE_MS);

    expect(usePermissionStore.getState().pendingRequests.get('waiting')).toEqual([request]);
    expect(trackedChats()).toEqual(['waiting']);
  });

  it('keeps polling a blocked chat through a failed probe so a resolved approval still clears', async () => {
    track('waiting');
    const request = { request_id: 'r1', tool_name: 'Bash', tool_input: {}, options: [], seq: 1 };
    checkChatStatus.mockResolvedValueOnce({
      has_active_task: true,
      pending_permissions: [request],
    });
    checkChatStatus.mockRejectedValueOnce(new ServiceError('denied', 'API_ERROR', undefined, 403));
    checkChatStatus.mockResolvedValueOnce({ has_active_task: true, pending_permissions: [] });

    renderHook(() => useGlobalStream());
    await vi.advanceTimersByTimeAsync(INITIAL_PRUNE_MS);
    await vi.advanceTimersByTimeAsync(PRUNE_INTERVAL_MS);
    expect(trackedChats()).toEqual(['waiting']);

    await vi.advanceTimersByTimeAsync(PRUNE_INTERVAL_MS);
    expect(usePermissionStore.getState().pendingRequests.has('waiting')).toBe(false);
  });
});
