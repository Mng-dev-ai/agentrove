// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AuthEventSource } from '@/services/authEventSource';
import { subscribeChatEventsFeed } from './chatEventsFeed';

vi.mock('@/utils/logger', () => ({ logger: { error: vi.fn() } }));

class FakeEventSource {
  static readonly CLOSED = 2;
  readyState = 1;
  stalled = false;
  closed = false;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  private listeners = new Map<string, (event: Event) => void>();

  addEventListener(name: string, listener: (event: Event) => void) {
    this.listeners.set(name, listener);
  }

  close() {
    this.closed = true;
  }

  emit(name: string, data?: string) {
    this.listeners.get(name)?.({ data } as MessageEvent);
  }

  fail(fatal: boolean) {
    if (fatal) this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
}

const REOPEN_DELAY_MS = 15_000;

let sources: FakeEventSource[];
let unsubscribes: (() => void)[];
let createSource: ReturnType<typeof vi.fn<() => Promise<AuthEventSource>>>;
const onChatEvent = vi.fn();
const onResync = vi.fn();
const onWake = vi.fn();

const subscribe = () => {
  const unsubscribe = subscribeChatEventsFeed({
    createSource,
    onChatEvent,
    onResync,
    onWake,
    resyncOnOpen: false,
    logContext: 'test',
  });
  unsubscribes.push(unsubscribe);
  return unsubscribe;
};

const setVisibility = (state: DocumentVisibilityState) => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
};

const wake = () => {
  window.dispatchEvent(new Event('online'));
  document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  onChatEvent.mockReset();
  onResync.mockReset();
  onWake.mockReset();
  sources = [];
  unsubscribes = [];
  createSource = vi.fn(async () => {
    const source = new FakeEventSource();
    sources.push(source);
    return source as unknown as AuthEventSource;
  });
});

afterEach(() => {
  for (const unsubscribe of unsubscribes) unsubscribe();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('subscribeChatEventsFeed', () => {
  it('forwards chat events without resyncing on the initial open', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);

    sources[0].onopen?.();
    sources[0].emit('chat_event', '{"kind":"title_updated"}');

    expect(onChatEvent).toHaveBeenCalledWith(
      expect.objectContaining({ data: '{"kind":"title_updated"}' }),
    );
    expect(onResync).not.toHaveBeenCalled();
  });

  it('resyncs once after a transient drop without opening a new source', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);

    sources[0].fail(false);
    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS);
    expect(createSource).toHaveBeenCalledTimes(1);

    sources[0].onopen?.();
    sources[0].onopen?.();
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('reopens a fatally closed feed after the delay and resyncs when it opens', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);

    sources[0].fail(true);
    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS - 1);
    expect(createSource).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(createSource).toHaveBeenCalledTimes(2);

    sources[1].onopen?.();
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('retries a failed open and stops retrying once unsubscribed', async () => {
    createSource.mockRejectedValueOnce(new Error('token refresh failed'));
    const unsubscribe = subscribe();
    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS);
    expect(createSource).toHaveBeenCalledTimes(2);

    sources[0].onopen?.();
    expect(onResync).toHaveBeenCalledTimes(1);

    sources[0].fail(true);
    unsubscribe();
    wake();
    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS * 2);
    expect(createSource).toHaveBeenCalledTimes(2);
    expect(sources[0].closed).toBe(true);
  });

  it('closes a source that finishes opening after unsubscribe', async () => {
    let resolveSource!: (source: AuthEventSource) => void;
    createSource.mockReturnValueOnce(new Promise((resolve) => (resolveSource = resolve)));
    const unsubscribe = subscribe();

    unsubscribe();
    const late = new FakeEventSource();
    resolveSource(late as unknown as AuthEventSource);
    await vi.advanceTimersByTimeAsync(0);

    expect(late.closed).toBe(true);
  });

  it('reopens a pending feed at once on wake, once for simultaneous events', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].fail(true);

    window.dispatchEvent(new Event('online'));
    expect(createSource).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(createSource).toHaveBeenCalledTimes(2);
    expect(onWake).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS);
    expect(createSource).toHaveBeenCalledTimes(2);

    sources[1].onopen?.();
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('opens nothing on wake after an ordinary retry has succeeded', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].fail(true);
    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS);
    sources[1].onopen?.();

    wake();
    await vi.advanceTimersByTimeAsync(0);

    expect(createSource).toHaveBeenCalledTimes(2);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('keeps a feed with fresh heartbeats across visibility changes', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].onopen?.();

    for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += REOPEN_DELAY_MS) {
      await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS);
      setVisibility('hidden');
      setVisibility('visible');
    }

    expect(createSource).toHaveBeenCalledTimes(1);
    expect(onResync).not.toHaveBeenCalled();
  });

  it('reopens on return after 6 s hidden but not after 4 s', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].onopen?.();
    await vi.advanceTimersByTimeAsync(60_000);

    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(4000);
    setVisibility('visible');
    expect(createSource).toHaveBeenCalledTimes(1);

    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(6000);
    wake();
    expect(createSource).toHaveBeenCalledTimes(1);
    setVisibility('visible');
    setVisibility('visible');
    expect(createSource).toHaveBeenCalledTimes(2);
    expect(sources[0].closed).toBe(true);

    await vi.advanceTimersByTimeAsync(0);
    sources[1].onopen?.();
    setVisibility('visible');
    expect(createSource).toHaveBeenCalledTimes(2);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('opens one connection when it returns during the reconnect delay', async () => {
    const openStream = vi
      .fn<(endpoint: string, signal: AbortSignal) => Promise<Response>>()
      .mockResolvedValue(
        new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } }),
      )
      .mockRejectedValueOnce(new Error('connection reset'));
    createSource.mockImplementation(async () => new AuthEventSource({ openStream }, '/events'));
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(6000);
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    expect(openStream).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(5000);

    expect(openStream).toHaveBeenCalledTimes(2);
  });

  it('replaces a stalled feed once on becoming visible and ignores the old source', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].onopen?.();

    sources[0].stalled = true;
    setVisibility('visible');
    setVisibility('visible');
    expect(sources[0].closed).toBe(true);
    expect(createSource).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(0);
    sources[1].onopen?.();
    setVisibility('visible');
    expect(createSource).toHaveBeenCalledTimes(2);
    expect(onResync).toHaveBeenCalledTimes(1);

    sources[0].fail(true);
    await vi.advanceTimersByTimeAsync(REOPEN_DELAY_MS * 2);
    sources[1].onopen?.();
    expect(createSource).toHaveBeenCalledTimes(2);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('resyncs when a visible feed reconnects natively after a stall', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].onopen?.();

    sources[0].emit('stall');
    sources[0].onopen?.();

    expect(createSource).toHaveBeenCalledTimes(1);
    expect(onResync).toHaveBeenCalledTimes(1);
  });

  it('ignores a wake while hidden or offline', async () => {
    subscribe();
    await vi.advanceTimersByTimeAsync(0);
    sources[0].fail(true);

    setVisibility('hidden');
    window.dispatchEvent(new Event('online'));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    setVisibility('visible');
    wake();

    expect(createSource).toHaveBeenCalledTimes(1);
  });
});
