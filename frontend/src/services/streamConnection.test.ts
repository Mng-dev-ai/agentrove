// @vitest-environment jsdom

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { apiClient } from '@/lib/api';
import { useStreamStore } from '@/store/streamStore';
import { chatStorage } from '@/utils/storage';
import { streamConnection } from './streamConnection';

const { FakeEventSource } = vi.hoisted(() => {
  class FakeEventSource {
    static CLOSED = 2;
    static instances: FakeEventSource[] = [];
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    readyState = 1;
    stalled = false;
    private listeners = new Map<string, (event: Event) => void>();

    constructor(
      _client: unknown,
      public url: string,
    ) {
      FakeEventSource.instances.push(this);
    }

    addEventListener(type: string, listener: (event: Event) => void) {
      this.listeners.set(type, listener);
    }

    emit(type: string, data?: string) {
      this.listeners.get(type)?.(new MessageEvent(type, { data }));
    }

    close() {
      this.closed = true;
      this.readyState = FakeEventSource.CLOSED;
    }

    get cursors(): Record<string, number> {
      return JSON.parse(new URL(this.url, 'http://localhost').searchParams.get('cursors') ?? '{}');
    }
  }
  return { FakeEventSource };
});

vi.mock('@/services/authEventSource', () => ({ AuthEventSource: FakeEventSource }));

const handlers = {
  onOpen: vi.fn(),
  onEnvelopeData: vi.fn(),
  onConnectionFailure: vi.fn(),
};

const sources = () => FakeEventSource.instances;
const latest = () => sources()[sources().length - 1];
const settle = () => vi.advanceTimersByTimeAsync(0);

function startStream(chatId: string, id = `s-${chatId}`) {
  useStreamStore.getState().addStream({
    id,
    chatId,
    messageId: `m-${chatId}`,
    startTime: 0,
    isActive: true,
  });
}

beforeAll(() => {
  streamConnection.configure(handlers);
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(apiClient, 'getValidToken').mockResolvedValue('tok');
  FakeEventSource.instances = [];
  chatStorage.removeEventId('c1');
});

afterEach(() => {
  for (const id of [...useStreamStore.getState().activeStreams.keys()]) {
    useStreamStore.getState().removeStream(id);
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('streamConnection', () => {
  it('opens one feed with stored resume cursors and closes it when the last stream ends', async () => {
    chatStorage.setEventId('c1', '17');
    startStream('c1');
    await settle();

    expect(sources()).toHaveLength(1);
    expect(latest().cursors).toEqual({ c1: 17 });

    latest().emit('stream', '{"seq":18}');
    expect(handlers.onEnvelopeData).toHaveBeenCalledWith('{"seq":18}');

    useStreamStore.getState().removeStream('s-c1');
    expect(latest().closed).toBe(true);
  });

  it('reopens with fresh cursors only when a chat is missing from the replay set', async () => {
    startStream('c1');
    await settle();
    startStream('c2');
    await settle();
    expect(sources()).toHaveLength(1);

    streamConnection.requestReplay('c2');
    await settle();
    expect(sources()).toHaveLength(2);
    expect(sources()[0].closed).toBe(true);
    expect(latest().cursors).toEqual({ c1: 0, c2: 0 });

    streamConnection.requestReplay('c2');
    await settle();
    expect(sources()).toHaveLength(2);
  });

  it('backs off exponentially on errors, capped at 15s, and keeps retrying without failing chats', async () => {
    startStream('c1');
    await settle();

    const delays = [1000, 2000, 4000, 8000, 15000, 15000, 15000];
    for (const delay of delays) {
      chatStorage.setEventId('c1', '5');
      latest().onerror?.();
      await vi.advanceTimersByTimeAsync(delay - 1);
      const countBefore = sources().length;
      await vi.advanceTimersByTimeAsync(1);
      expect(sources()).toHaveLength(countBefore + 1);
      expect(latest().cursors).toEqual({ c1: 5 });
    }

    expect(handlers.onConnectionFailure).not.toHaveBeenCalled();
  });

  it('resets the retry budget once a connection has stayed open', async () => {
    startStream('c1');
    await settle();

    for (let i = 0; i < 5; i++) {
      latest().onerror?.();
      await vi.advanceTimersByTimeAsync(15000);
    }
    latest().onopen?.();
    expect(handlers.onOpen).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);

    latest().onerror?.();
    expect(handlers.onConnectionFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sources()).toHaveLength(7);
  });

  it('resumes after the last event of this tab when another tab is ahead', async () => {
    chatStorage.setEventId('c1', '5');
    startStream('c1');
    await settle();
    vi.resetModules();
    const otherTab = await import('@/utils/storage');
    otherTab.chatStorage.setEventId('c1', '9');

    latest().onerror?.();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sources()).toHaveLength(2);
    expect(latest().cursors).toEqual({ c1: 5 });
  });

  it('fails the chats without opening a feed when no token can be minted', async () => {
    vi.mocked(apiClient.getValidToken).mockResolvedValue(null);
    startStream('c1');
    await settle();

    expect(sources()).toHaveLength(0);
    expect(handlers.onConnectionFailure).toHaveBeenCalledWith(['c1']);
  });

  it('reopens a stalled feed at once with fresh cursors', async () => {
    chatStorage.setEventId('c1', '5');
    startStream('c1');
    await settle();

    chatStorage.setEventId('c1', '9');
    latest().emit('stall');
    await settle();

    expect(sources()).toHaveLength(2);
    expect(sources()[0].closed).toBe(true);
    expect(latest().cursors).toEqual({ c1: 9 });
  });

  it('pauses offline without failing chats and resumes online with the stored cursor', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    startStream('c1');
    await settle();
    expect(sources()).toHaveLength(1);

    chatStorage.setEventId('c1', '17');
    online.mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    expect(latest().closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60000);
    expect(sources()).toHaveLength(1);
    expect(handlers.onConnectionFailure).not.toHaveBeenCalled();

    online.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(100);
    expect(sources()).toHaveLength(2);
    expect(latest().cursors).toEqual({ c1: 17 });
    expect(handlers.onConnectionFailure).not.toHaveBeenCalled();
  });

  it('keeps a healthy feed on visibility changes but reopens a stale feed once', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    startStream('c1');
    await settle();

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(100);
    expect(sources()).toHaveLength(1);
    expect(latest().closed).toBe(false);

    latest().stalled = true;
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(100);
    expect(sources()).toHaveLength(2);
    expect(sources()[0].closed).toBe(true);
  });

  it('reopens a live feed once after 6 s hidden but not after 4 s', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const hideFor = async (ms: number) => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(ms);
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(200);
    };
    startStream('c1');
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);

    await hideFor(4000);
    expect(sources()).toHaveLength(1);

    chatStorage.setEventId('c1', '9');
    await hideFor(6000);
    expect(sources()).toHaveLength(2);
    expect(sources()[0].closed).toBe(true);
    expect(latest().cursors).toEqual({ c1: 9 });
  });

  it('opens one feed when a retry is due while a long return is debounced', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    startStream('c1');
    await settle();
    latest().onerror?.();
    await vi.advanceTimersByTimeAsync(950);

    visibility.mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.setSystemTime(Date.now() + 6000);
    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(5000);

    expect(sources()).toHaveLength(2);
    expect(latest().closed).toBe(false);
  });

  const attachChat = async () => {
    startStream('c2');
    streamConnection.requestReplay('c2');
    await settle();
  };

  it('reports no gap on a clean first open, then one on every reopen', async () => {
    startStream('c1');
    await settle();
    latest().onopen?.();
    expect(handlers.onOpen).toHaveBeenLastCalledWith({ afterGap: false });

    await attachChat();
    latest().onopen?.();
    expect(handlers.onOpen).toHaveBeenCalledTimes(2);
    expect(handlers.onOpen).toHaveBeenLastCalledWith({ afterGap: true });
  });

  it('reports no gap when a replay request replaces a feed that never opened', async () => {
    startStream('c1');
    await settle();
    await attachChat();
    expect(sources()).toHaveLength(2);

    latest().onopen?.();
    expect(handlers.onOpen).toHaveBeenLastCalledWith({ afterGap: false });
  });

  it.each([
    {
      source: 'an error',
      interrupt: async () => {
        latest().onerror?.();
        await vi.advanceTimersByTimeAsync(1000);
      },
    },
    {
      source: 'a stall',
      interrupt: async () => {
        latest().emit('stall');
        await settle();
      },
    },
    {
      source: 'going offline',
      interrupt: async () => {
        window.dispatchEvent(new Event('offline'));
        await attachChat();
      },
    },
    {
      source: 'resuming a stale feed',
      interrupt: async () => {
        latest().stalled = true;
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(100);
      },
    },
    {
      source: 'a failed connect',
      interrupt: async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.mocked(apiClient.getValidToken).mockRejectedValueOnce(new Error('network'));
        await attachChat();
        await vi.advanceTimersByTimeAsync(1000);
      },
    },
    {
      source: 'a lost token',
      interrupt: async () => {
        vi.mocked(apiClient.getValidToken).mockResolvedValueOnce(null);
        await attachChat();
        await vi.advanceTimersByTimeAsync(15000);
      },
    },
  ])('reports a gap on a first open after $source', async ({ interrupt }) => {
    const release = streamConnection.retain(apiClient);
    startStream('c1');
    streamConnection.requestReplay('c1');
    await settle();
    const unopened = latest();

    await interrupt();
    expect(latest()).not.toBe(unopened);
    latest().onopen?.();
    expect(handlers.onOpen).toHaveBeenLastCalledWith({ afterGap: true });
    release();
  });
});
