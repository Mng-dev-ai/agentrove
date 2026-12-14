// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { instanceService } from '@/services/instanceService';
import { useUIStore } from '@/store/uiStore';
import type { InstanceInfo } from '@/types/machine.types';
import { logger } from '@/utils/logger';
import type { BrowserServerState } from './browserReducer';
import { BrowserPane } from './BrowserPane';

const SERVER_STATE: BrowserServerState = {
  status: 'ready',
  install_progress: null,
  tabs: [{ id: 't1', url: 'http://localhost:3000/', title: 'App', active: true }],
  url: 'http://localhost:3000/',
  loading: false,
  viewport: { width: 1280, height: 800 },
  control: 'agent',
  agent_chat: { title: 'Fix login' },
  dialog: null,
  error: null,
};

const UPDATE_MESSAGE = 'Browser not available on this machine. Update Agentrove there.';

const LATER = Math.floor(Date.now() / 1000) + 86_400;

interface PendingDecode {
  blob: Blob;
  bitmap: { close: ReturnType<typeof vi.fn> };
  resolve: () => void;
  reject: (error: Error) => void;
}

const mocks = vi.hoisted(() => ({
  getValidToken: vi.fn().mockResolvedValue('browser-token'),
  toastError: vi.fn(),
}));

vi.mock('react-hot-toast', () => ({ default: { success: vi.fn(), error: mocks.toastError } }));

vi.mock('@/lib/api', () => ({
  resolveSandboxClient: () => ({ getValidToken: mocks.getValidToken }),
  resolveSandboxWs: () => 'wss://sandbox.example.test',
}));

// Reports an 800×600 surface, so the pane can send its view.
class SizedResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe() {
    const entry = { contentRect: { width: 800, height: 600 } } as ResizeObserverEntry;
    this.callback([entry], this as unknown as ResizeObserver);
  }
  disconnect() {}
}

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static OPEN = 1;

  readyState = 0;
  send = vi.fn();
  private listeners = new Map<string, Set<EventListener>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: EventListener): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: EventListener): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.dispatch('open', new Event('open'));
  }

  message(data: Record<string, unknown>): void {
    this.dispatch('message', new MessageEvent('message', { data: JSON.stringify(data) }));
  }

  frame(data: Blob): void {
    this.dispatch('message', new MessageEvent('message', { data }));
  }

  serverClose(code: number): void {
    this.readyState = 3;
    this.dispatch('close', new CloseEvent('close', { code }));
  }

  sentMessages(): unknown[] {
    return this.send.mock.calls.map(([payload]) => JSON.parse(payload as string) as unknown);
  }

  private dispatch(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function renderPane(instance: InstanceInfo = { instance_id: 'instance-1' }) {
  vi.spyOn(instanceService, 'getInstance').mockResolvedValue(instance);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <BrowserPane chatId="chat-1" sandboxId="sandbox-1" isVisible />
    </QueryClientProvider>,
  );
}

async function connect(state: Partial<BrowserServerState> = {}): Promise<FakeWebSocket> {
  renderPane();
  await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
  const ws = FakeWebSocket.instances[0]!;
  act(() => {
    ws.open();
    ws.message({ type: 'state', ...SERVER_STATE, ...state });
  });
  return ws;
}

function stubDecodes(): PendingDecode[] {
  const decodes: PendingDecode[] = [];
  vi.stubGlobal(
    'createImageBitmap',
    (blob: Blob) =>
      new Promise((resolve, reject) => {
        const bitmap = { close: vi.fn() };
        decodes.push({ blob, bitmap, resolve: () => resolve(bitmap), reject });
      }),
  );
  return decodes;
}

function stubCanvas(): ReturnType<typeof vi.fn> {
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    clearRect: vi.fn(),
    drawImage,
  } as never);
  return drawImage;
}

function frameAcks(ws: FakeWebSocket): number {
  return ws.sentMessages().filter((sent) => (sent as { type: string }).type === 'frame_ack').length;
}

function pasteCookies(...domains: [string, string][]) {
  fireEvent.change(screen.getByLabelText('Exported cookies'), {
    target: {
      value: domains
        .map(
          ([domain, name]) =>
            `${domain}\t${domain.startsWith('.') ? 'TRUE' : 'FALSE'}\t/\tTRUE\t${LATER}\t${name}\tv`,
        )
        .join('\n'),
    },
  });
}

function sentImport(ws: FakeWebSocket): { id: string } {
  const imports = ws
    .sentMessages()
    .filter((sent) => (sent as { type: string }).type === 'cookies_import');
  return imports[imports.length - 1] as { id: string };
}

describe('BrowserPane', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends one navigate for one request when two live panes share the sandbox', async () => {
    vi.spyOn(instanceService, 'getInstance').mockResolvedValue({ instance_id: 'instance-1' });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <BrowserPane chatId="chat-1" sandboxId="sandbox-1" isVisible />
        <BrowserPane chatId="chat-2" sandboxId="sandbox-1" isVisible />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    act(() => {
      for (const ws of FakeWebSocket.instances) {
        ws.open();
        ws.message({ type: 'state', ...SERVER_STATE });
      }
    });

    act(() => {
      useUIStore.setState({ pendingBrowserUrl: { chatId: 'chat-2', url: 'https://example.com/' } });
    });

    const navigates = FakeWebSocket.instances.map((ws) =>
      ws.sentMessages().filter((sent) => (sent as { type: string }).type === 'navigate'),
    );
    expect(navigates).toEqual([[], [{ type: 'navigate', url: 'https://example.com/' }]]);
    expect(useUIStore.getState().pendingBrowserUrl).toBeNull();
  });

  it('takes control from the agent and releases it once the state says user', async () => {
    const ws = await connect();
    expect(ws.url).toBe('wss://sandbox.example.test/sandbox-1/browser');
    expect(ws.sentMessages()[0]).toEqual({ type: 'auth', token: 'browser-token' });
    const takeControl = screen.getByRole('button', {
      name: 'Take control · agent is using the browser (Fix login)',
    });

    fireEvent.click(takeControl);
    expect(ws.sentMessages()).toContainEqual({ type: 'take_control' });

    act(() => ws.message({ type: 'state', ...SERVER_STATE, control: 'user', agent_chat: null }));
    expect(screen.getByText('You have control')).toBeTruthy();

    const release = screen.getByRole('button', { name: 'Release to agent' });
    expect(release.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(release);
    expect(ws.sentMessages()).toContainEqual({ type: 'release' });
  });

  it('answers a page dialog with OK', async () => {
    const ws = await connect({
      control: 'idle',
      dialog: { kind: 'alert', message: 'Saved', default: '' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(ws.sentMessages()).toContainEqual({ type: 'dialog', accept: true });
  });

  it('decodes frames one at a time, skips superseded ones and acks each in order', async () => {
    const decodes = stubDecodes();
    const drawImage = stubCanvas();
    const ws = await connect();
    const [a, b, c] = ['a', 'b', 'c'].map((name) => new Blob([name]));

    act(() => [a, b, c].forEach((blob) => ws.frame(blob!)));
    expect(decodes.map((decode) => decode.blob)).toEqual([a]);
    expect(frameAcks(ws)).toBe(0);

    await act(async () => decodes[0]!.resolve());
    await waitFor(() => expect(decodes).toHaveLength(2));
    expect(decodes[1]!.blob).toBe(c);
    expect(frameAcks(ws)).toBe(2);

    await act(async () => decodes[1]!.resolve());
    await waitFor(() => expect(frameAcks(ws)).toBe(3));
    expect(drawImage.mock.calls.at(-1)?.[0]).toBe(decodes[1]!.bitmap);
  });

  it('keeps decoding after a failed decode', async () => {
    const decodes = stubDecodes();
    const drawImage = stubCanvas();
    const logError = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const ws = await connect();
    const [a, b, c] = ['a', 'b', 'c'].map((name) => new Blob([name]));

    act(() => [a, b, c].forEach((blob) => ws.frame(blob!)));
    await act(async () => decodes[0]!.reject(new Error('bad jpeg')));
    await waitFor(() => expect(decodes).toHaveLength(2));
    expect(frameAcks(ws)).toBe(2);
    await act(async () => decodes[1]!.resolve());
    await waitFor(() => expect(frameAcks(ws)).toBe(3));

    expect(decodes.map((decode) => decode.blob)).toEqual([a, c]);
    expect(drawImage.mock.calls.at(-1)?.[0]).toBe(decodes[1]!.bitmap);
    expect(logError).toHaveBeenCalledOnce();
  });

  it('drops the frames of a closed socket without drawing or acking them', async () => {
    const decodes = stubDecodes();
    const drawImage = stubCanvas();
    const first = await connect();
    const [a, b, c] = ['a', 'b', 'c'].map((name) => new Blob([name]));
    act(() => [a, b].forEach((blob) => first.frame(blob!)));

    act(() => first.serverClose(1006));
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
    const second = FakeWebSocket.instances[1]!;
    act(() => {
      second.open();
      second.message({ type: 'state', ...SERVER_STATE });
    });
    act(() => second.frame(c!));
    await waitFor(() => expect(decodes).toHaveLength(2));
    await act(async () => decodes[1]!.resolve());
    await waitFor(() => expect(frameAcks(second)).toBe(1));
    await act(async () => decodes[0]!.resolve());

    expect(decodes.map((decode) => decode.blob)).toEqual([a, c]);
    expect(decodes[0]!.bitmap.close).toHaveBeenCalledOnce();
    expect(drawImage.mock.calls.at(-1)?.[0]).toBe(decodes[1]!.bitmap);
    expect(frameAcks(first)).toBe(0);
  });

  it('reopens the socket from the disconnected overlay', async () => {
    const ws = await connect();
    act(() => ws.serverClose(1006));

    expect(screen.getByText('Browser disconnected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(2));
  });

  it('asks to update a machine without capabilities whose socket closes before any state', async () => {
    renderPane({ instance_id: 'instance-1' });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await act(async () => {});
    act(() => FakeWebSocket.instances[0]!.serverClose(1006));

    expect(screen.getByText(UPDATE_MESSAGE)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('reports a pre-state close on a browser-capable machine as a disconnect', async () => {
    renderPane({ instance_id: 'instance-1', capabilities: ['workspace_browser'] });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]!.serverClose(1006));

    expect(await screen.findByText('Browser disconnected')).toBeTruthy();
    expect(screen.queryByText(UPDATE_MESSAGE)).toBeNull();
  });

  it('shows an unsupported machine with no socket left open', async () => {
    renderPane({ instance_id: 'instance-1', capabilities: ['channel_member_turn'] });

    expect(await screen.findByText(UPDATE_MESSAGE)).toBeTruthy();
    expect(FakeWebSocket.instances.every((ws) => ws.readyState === 3)).toBe(true);
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('shows the first-use download, then its failure with a Retry that sends the view', async () => {
    vi.stubGlobal('ResizeObserver', SizedResizeObserver);
    const ws = await connect({ status: 'installing', install_progress: 40, tabs: [], url: '' });
    expect(screen.getByText('Downloading the browser for first use… 40%')).toBeTruthy();

    act(() =>
      ws.message({
        type: 'state',
        ...SERVER_STATE,
        status: 'unavailable',
        error: { code: 'browser_install_failed', message: 'The browser download failed: 503' },
      }),
    );
    expect(screen.getByText('The browser download failed: 503')).toBeTruthy();
    const views = () =>
      ws.sentMessages().filter((message) => (message as { type: string }).type === 'view');
    await waitFor(() => expect(views()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(views()).toEqual([
      { type: 'view', width: 800, height: 600, visible: true, auto: true, max_in_flight: 6 },
      { type: 'view', width: 800, height: 600, visible: true, auto: false, max_in_flight: 6 },
    ]);
  });

  it('sends the wheel events of one animation frame as one summed wheel message', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const ws = await connect({ control: 'user' });
    const canvas = screen.getByLabelText('Workspace browser page');
    const wheels = () =>
      ws.sentMessages().filter((message) => (message as { type: string }).type === 'wheel');

    for (const deltaY of [4, 6, 10]) fireEvent.wheel(canvas, { deltaX: 1, deltaY });
    expect(wheels()).toHaveLength(0);
    act(() => frames.splice(0).forEach((callback) => callback(0)));

    expect(wheels()).toEqual([expect.objectContaining({ type: 'wheel', dx: 3, dy: 20 })]);
  });

  it('scrolls by a touch drag past the slop, one summed wheel per frame against the finger', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const ws = await connect({ control: 'user' });
    const canvas = screen.getByLabelText('Workspace browser page');
    canvas.setPointerCapture = vi.fn();
    // 800×600 CSS px over the 1280×800 page: 0.625 CSS px per page px.
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    const wheels = () =>
      ws.sentMessages().filter((message) => (message as { type: string }).type === 'wheel');
    const touch = { pointerId: 1, pointerType: 'touch' };
    const runFrames = () => act(() => frames.splice(0).forEach((callback) => callback(0)));

    fireEvent.pointerDown(canvas, { ...touch, clientX: 100, clientY: 300 });
    fireEvent.pointerMove(canvas, { ...touch, clientX: 102, clientY: 297 });
    runFrames();
    expect(wheels()).toHaveLength(0);

    fireEvent.pointerMove(canvas, { ...touch, clientX: 105, clientY: 290 });
    fireEvent.pointerMove(canvas, { ...touch, clientX: 110, clientY: 280 });
    runFrames();

    expect(wheels()).toEqual([expect.objectContaining({ type: 'wheel', dx: -16, dy: 32 })]);
  });

  it('ignores the compatibility mouse press after a touch drag until the next pointerdown', async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const ws = await connect({ control: 'user' });
    const canvas = screen.getByLabelText('Workspace browser page');
    canvas.setPointerCapture = vi.fn();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    const mouseActions = () =>
      ws
        .sentMessages()
        .filter((message) => (message as { type: string }).type === 'mouse')
        .map((message) => (message as { action: string }).action);
    const touch = { pointerId: 1, pointerType: 'touch' };
    const press = { clientX: 110, clientY: 280, button: 0, detail: 1 };

    fireEvent.pointerDown(canvas, { ...touch, clientX: 100, clientY: 300 });
    fireEvent.pointerMove(canvas, { ...touch, clientX: 110, clientY: 280 });
    fireEvent.pointerUp(canvas, { ...touch, clientX: 110, clientY: 280 });
    fireEvent.mouseDown(canvas, press);
    fireEvent.mouseUp(canvas, press);
    expect(mouseActions()).toEqual([]);

    fireEvent.pointerMove(canvas, { pointerId: 2, pointerType: 'mouse', ...press });
    fireEvent.mouseMove(canvas, press);
    act(() => frames.splice(0).forEach((callback) => callback(0)));
    expect(mouseActions()).toEqual(['move']);

    fireEvent.pointerDown(canvas, { pointerId: 2, pointerType: 'mouse', ...press });
    fireEvent.mouseDown(canvas, press);
    fireEvent.mouseUp(canvas, press);
    expect(mouseActions()).toEqual(['move', 'down', 'up']);
  });

  it('flings from the release, one wheel per frame, and a new touch stops it', async () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
    const ws = await connect({ control: 'user' });
    const canvas = screen.getByLabelText('Workspace browser page');
    canvas.setPointerCapture = vi.fn();
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    const wheels = () =>
      ws.sentMessages().filter((message) => (message as { type: string }).type === 'wheel');
    const runFrames = (now: number) =>
      act(() => {
        const callbacks = [...frames.values()];
        frames.clear();
        callbacks.forEach((callback) => callback(now));
      });
    // jsdom stamps events with Date.now().
    const now = vi.spyOn(Date, 'now');
    const touch = { pointerId: 1, pointerType: 'touch', clientX: 100 };

    now.mockReturnValue(1000);
    fireEvent.pointerDown(canvas, { ...touch, clientY: 300 });
    now.mockReturnValue(1016);
    fireEvent.pointerMove(canvas, { ...touch, clientY: 290 });
    now.mockReturnValue(1032);
    fireEvent.pointerMove(canvas, { ...touch, clientY: 280 });
    runFrames(1040);
    const dragWheels = wheels().length;

    // 10 CSS px per 16 ms upward, released after an 80 ms hold.
    now.mockReturnValue(1112);
    fireEvent.pointerUp(canvas, { ...touch, clientY: 280 });
    runFrames(1128);
    const fling = wheels().slice(dragWheels);
    expect(fling).toHaveLength(1);
    expect((fling[0] as { dy: number }).dy).toBeCloseTo(16 * Math.exp(-16 / 325), 6);

    fireEvent.pointerDown(canvas, { ...touch, pointerId: 2, clientY: 400 });
    runFrames(1144);
    expect(wheels()).toHaveLength(dragWheels + 1);
  });

  it('sends a pending wheel before a key pressed in the same animation frame', async () => {
    vi.stubGlobal('requestAnimationFrame', () => 1);
    const ws = await connect({ control: 'user' });
    const canvas = screen.getByLabelText('Workspace browser page');

    fireEvent.wheel(canvas, { deltaY: 10 });
    fireEvent.keyDown(canvas, { key: 'a', code: 'KeyA', keyCode: 65 });

    expect(
      ws
        .sentMessages()
        .map((message) => (message as { type: string }).type)
        .filter((type) => type === 'wheel' || type === 'key'),
    ).toEqual(['wheel', 'key']);
  });

  it('reports a hidden document as an invisible view and a visible one again', async () => {
    vi.stubGlobal('ResizeObserver', SizedResizeObserver);
    const ws = await connect();
    const views = () =>
      ws.sentMessages().filter((message) => (message as { type: string }).type === 'view');
    await waitFor(() => expect(views()).toHaveLength(1));
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };

    try {
      setVisibility('hidden');
      setVisibility('visible');
    } finally {
      Reflect.deleteProperty(document, 'visibilityState');
    }

    expect(views().slice(1)).toEqual([
      { type: 'view', width: 800, height: 600, visible: false, auto: true, max_in_flight: 6 },
      { type: 'view', width: 800, height: 600, visible: true, auto: true, max_in_flight: 6 },
    ]);
  });

  it('shows Import cookies only with cookie_import, enabled while ready or stopped', async () => {
    const ws = await connect();
    expect(screen.queryByRole('button', { name: 'Import cookies' })).toBeNull();

    const importButton = () => screen.getByRole('button', { name: 'Import cookies' });
    for (const [status, disabled] of [
      ['ready', false],
      ['stopped', false],
      ['starting', true],
      ['installing', true],
      ['unavailable', true],
    ] as const) {
      act(() => ws.message({ type: 'state', ...SERVER_STATE, status, cookie_import: true }));
      expect((importButton() as HTMLButtonElement).disabled).toBe(disabled);
    }
  });

  it('imports only the cookies of the selected domain', async () => {
    const ws = await connect({ cookie_import: true });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    pasteCookies(['.one.example', 'a'], ['two.example', 'b']);

    const importSelected = screen.getByRole('button', { name: 'Import 0 cookies' });
    expect((importSelected as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'two.example this host only · 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 cookie' }));

    const imports = ws
      .sentMessages()
      .filter((message) => (message as { type: string }).type === 'cookies_import');
    expect(imports).toEqual([
      {
        type: 'cookies_import',
        id: expect.stringMatching(/^[A-Za-z0-9_-]{1,64}$/),
        cookies: [
          {
            name: 'b',
            value: 'v',
            domain: 'two.example',
            path: '/',
            httpOnly: false,
            secure: true,
            expires: LATER,
          },
        ],
      },
    ]);
  });

  it('preselects every row only when the export has a single host', async () => {
    await connect({ cookie_import: true });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    const checked = () =>
      screen
        .getAllByRole('checkbox')
        .filter((box) => (box as HTMLInputElement).checked)
        .map((box) => box.getAttribute('aria-label') ?? box.parentElement?.textContent);

    pasteCookies(['.one.example', 'a'], ['one.example', 'b']);
    expect(checked()).toEqual([
      'Select all',
      'one.example and subdomains · 1',
      'one.example this host only · 1',
    ]);

    fireEvent.click(screen.getByRole('button', { name: 'Use another export' }));
    pasteCookies(['one.example', 'a'], ['two.example', 'b']);
    expect(checked()).toEqual([]);
  });

  it('closes on its cookies_result and reports a socket closed while importing', async () => {
    const ws = await connect({ cookie_import: true });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    pasteCookies(['one.example', 'a']);
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 cookie' }));
    act(() =>
      ws.message({ type: 'cookies_result', id: sentImport(ws).id, stored: 1, dropped: [] }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    pasteCookies(['one.example', 'a']);
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 cookie' }));
    act(() => ws.serverClose(1006));
    expect(await screen.findByText('Connection lost; the import may be partial.')).toBeTruthy();
  });

  it('reports a pending import as a toast when the pane unmounts', async () => {
    const ws = await connect({ cookie_import: true });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    pasteCookies(['one.example', 'a']);
    fireEvent.click(screen.getByRole('button', { name: 'Import 1 cookie' }));
    expect(sentImport(ws)).toBeTruthy();

    cleanup();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Connection lost; the import may be partial.'),
    );
  });

  it('keeps hidden selections while Select all acts on the searched rows only', async () => {
    const ws = await connect({ cookie_import: true });
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    pasteCookies(
      ['alpha.example', 'sid'],
      ['beta.example', 'token'],
      ['gamma.example', 'token2'],
      ['delta.example', 'other'],
    );
    fireEvent.click(screen.getByRole('checkbox', { name: 'alpha.example this host only · 1' }));

    fireEvent.change(screen.getByLabelText('Search cookies'), { target: { value: ' TOKEN ' } });
    expect(screen.queryByText('alpha.example')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Import 3 cookies' }));

    const sent = sentImport(ws) as unknown as { cookies: { name: string }[] };
    expect(sent.cookies.map((cookie) => cookie.name).sort()).toEqual(['sid', 'token', 'token2']);
  });

  it('replaces cookies by clearing first and importing only after the clear succeeds', async () => {
    const ws = await connect({ cookie_import: true });
    const types = () => ws.sentMessages().map((sent) => (sent as { type: string }).type);
    const replace = () => {
      pasteCookies(['one.example', 'a']);
      fireEvent.click(screen.getByRole('radio', { name: 'Replace all' }));
      fireEvent.click(screen.getByRole('button', { name: 'Replace with 1 cookie' }));
      fireEvent.click(screen.getByRole('button', { name: 'Replace cookies' }));
      const clears = ws
        .sentMessages()
        .filter((sent) => (sent as { type: string }).type === 'cookies_clear');
      return (clears[clears.length - 1] as { id: string }).id;
    };

    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    const clearId = replace();
    expect(types()).not.toContain('cookies_import');
    act(() => ws.message({ type: 'cookies_result', id: clearId }));
    await waitFor(() => expect(sentImport(ws)).toBeTruthy());
    act(() =>
      ws.message({ type: 'cookies_result', id: sentImport(ws).id, stored: 1, dropped: [] }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    ws.send.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Import cookies' }));
    const failedId = replace();
    act(() =>
      ws.message({
        type: 'cookies_result',
        id: failedId,
        error: { code: 'browser_unavailable', message: 'The browser is not running.' },
      }),
    );
    expect(await screen.findByText('The browser is not running.')).toBeTruthy();
    expect(types()).not.toContain('cookies_import');
  });

  it('does not forward a keydown that an app shortcut already handled', async () => {
    const ws = await connect({ control: 'user' });
    const canvas = screen.getByLabelText('Workspace browser page');
    const keyMessages = () =>
      ws.sentMessages().filter((message) => (message as { type: string }).type === 'key');

    const consumeShortcut = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener('keydown', consumeShortcut, { capture: true });
    try {
      fireEvent.keyDown(canvas, { key: 'd', code: 'KeyD', ctrlKey: true, shiftKey: true });
    } finally {
      window.removeEventListener('keydown', consumeShortcut, { capture: true });
    }
    expect(keyMessages()).toHaveLength(0);

    fireEvent.keyDown(canvas, { key: 'd', code: 'KeyD', keyCode: 68 });
    expect(keyMessages()).toEqual([
      {
        type: 'key',
        action: 'down',
        key: 'd',
        code: 'KeyD',
        text: 'd',
        keyCode: 68,
        modifiers: 0,
      },
    ]);
  });
});
