import type { apiClient } from '@/lib/api';

type StreamClient = Pick<typeof apiClient, 'openStream'>;

const DEFAULT_RECONNECT_DELAY_MS = 3000;
// A half-open socket fires no error; silence past 3 server pings means dead.
const STALL_CHECK_INTERVAL_MS = 15_000;
const STALL_TIMEOUT_MS = 45_000;
const LINE_BREAK = /\r\n|\r|\n/;

export class AuthEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  readyState: number = AuthEventSource.CONNECTING;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;

  private readonly client: StreamClient;
  private readonly endpoint: string;
  // Null while waiting on the reconnect delay or once closed.
  private attempt: AbortController | null = null;
  private lastActivityAt = Date.now();
  private reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly watchdog = setInterval(() => {
    if (this.stalled) this.restart();
  }, STALL_CHECK_INTERVAL_MS);

  constructor(client: StreamClient, endpoint: string) {
    super();
    this.client = client;
    this.endpoint = endpoint;
    this.addEventListener('open', () => this.onopen?.());
    this.addEventListener('error', () => this.onerror?.());
    void this.connect();
  }

  get stalled(): boolean {
    return this.attempt !== null && Date.now() - this.lastActivityAt > STALL_TIMEOUT_MS;
  }

  get reconnecting(): boolean {
    return this.reconnectTimer !== null;
  }

  close(): void {
    this.readyState = AuthEventSource.CLOSED;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    clearInterval(this.watchdog);
    this.attempt?.abort();
    this.attempt = null;
  }

  private restart(): void {
    this.dispatchEvent(new Event('stall'));
    if (this.readyState === AuthEventSource.CLOSED) return;
    this.attempt?.abort();
    this.readyState = AuthEventSource.CONNECTING;
    void this.connect();
  }

  private async connect(): Promise<void> {
    const attempt = new AbortController();
    const { signal } = attempt;
    this.attempt = attempt;
    this.lastActivityAt = Date.now();
    let response: Response;
    try {
      response = await this.client.openStream(this.endpoint, signal);
    } catch {
      if (!signal.aborted) this.reconnect();
      return;
    }
    if (signal.aborted) return;

    const contentType = response.headers.get('Content-Type') ?? '';
    if (!response.ok || !response.body || !contentType.startsWith('text/event-stream')) {
      this.fail();
      return;
    }

    this.readyState = AuthEventSource.OPEN;
    this.lastActivityAt = Date.now();
    this.dispatchEvent(new Event('open'));
    await this.read(response.body, signal).catch(() => undefined);
    if (!signal.aborted) this.reconnect();
  }

  private reconnect(): void {
    if (this.readyState === AuthEventSource.CLOSED) return;
    this.attempt = null;
    this.readyState = AuthEventSource.CONNECTING;
    this.dispatchEvent(new Event('error'));
    if (this.readyState === AuthEventSource.CLOSED) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, this.reconnectDelayMs);
  }

  private fail(): void {
    if (this.readyState === AuthEventSource.CLOSED) return;
    this.close();
    this.dispatchEvent(new Event('error'));
  }

  private async read(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventType = '';
    let data = '';

    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      this.lastActivityAt = Date.now();
      buffer += decoder.decode(value, { stream: true });

      let match = LINE_BREAK.exec(buffer);
      while (match && !(match[0] === '\r' && match.index === buffer.length - 1)) {
        const line = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);

        if (line === '') {
          if (signal.aborted) return;
          if (data) {
            this.dispatchEvent(
              new MessageEvent(eventType || 'message', { data: data.slice(0, -1) }),
            );
          }
          eventType = '';
          data = '';
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon === -1 ? line : line.slice(0, colon);
          let fieldValue = colon === -1 ? '' : line.slice(colon + 1);
          if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1);

          if (field === 'event') {
            eventType = fieldValue;
          } else if (field === 'data') {
            data += `${fieldValue}\n`;
          } else if (field === 'retry' && /^\d+$/.test(fieldValue)) {
            this.reconnectDelayMs = Number(fieldValue);
          }
        }

        match = LINE_BREAK.exec(buffer);
      }
    }
  }
}
