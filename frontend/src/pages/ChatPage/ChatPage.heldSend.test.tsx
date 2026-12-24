// @vitest-environment jsdom
import { Fragment, StrictMode, type ReactNode } from 'react';
import { onlineManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import toast, { Toaster } from 'react-hot-toast';
import { MemoryRouter, Route, Routes, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { useAuthStore } from '@/store/authStore';
import { useChatSettingsStore } from '@/store/chatSettingsStore';
import { returnDraft, useDraftStore } from '@/store/draftStore';
import { useLaunchGateStore } from '@/store/launchGateStore';
import { useMessageQueueStore } from '@/store/messageQueueStore';
import { turnStartsByChat, useStreamStore } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import { makeMessage } from '@/test/fixtures';
import type { Message } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { ActiveStream } from '@/types/stream.types';
import type { TileId } from '@/types/ui.types';
import { buildComposerPrompt } from '@/utils/composerSelections';
import {
  authStorage,
  chatStorage,
  savedChatsStorage,
  unsentMessagesStorage,
} from '@/utils/storage';
import { ChatPage } from './ChatPage';

vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isMobileApp: () => true,
}));
vi.mock('@/components/layout/Sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/Layout/layoutState', () => ({ useLayoutSidebar: () => {} }));
vi.mock('@/components/chat/session-panel/PaneSessionPanel', () => ({
  PaneSessionPanel: () => null,
}));
vi.mock('@/components/layout/WorkspaceSurface/WorkspaceSurface', () => ({
  WorkspaceSurface: ({ renderView }: { renderView: RenderView }) => (
    <>
      <Fragment key="primary">{renderView('agent:primary', true)}</Fragment>
      <section key="split" aria-label="split">
        {renderView('agent:split-1', false)}
      </section>
    </>
  ),
  WorkspaceTile: ({ agent }: { agent: ReactNode }) => agent,
}));
vi.mock('@/components/chat/message-input/InputControls', () => ({
  ComposerFooter: () => null,
  ModelControls: () => null,
}));
vi.mock('@/components/chat/chat-window/MessageTrail', () => ({ MessageTrail: () => null }));
vi.mock('@/components/chat/chat-window/FindInChat', () => ({ FindInChat: () => null }));
vi.mock('@/components/chat/chat-window/ChatSelectionActions', () => ({
  ChatSelectionActions: () => null,
}));

type RenderView = (tileId: TileId, isVisible: boolean) => ReactNode;
type Answer = () => Response;

const DETAIL = '/chats/c1';
const MESSAGES = '/chats/c1/messages';
const SPLIT_DETAIL = '/chats/c2';
const SPLIT_MESSAGES = '/chats/c2/messages';
const MODELS = '/models/';
const SETTINGS = '/settings/';
const SEND = '/chat/chat';
const QUEUE = '/chats/c1/queue';
const RECORD = 'agentrove-unsent-messages';
const PERSONA = 'Reviewer';
const ANY_UNSENT = /^Message not sent/;
const ARCHIVED = 'Message not sent. This chat was archived.';
const LEFT = "Message not sent. It's still in that chat.";
const UNREAD = "Message not sent. It's still in the composer.";

const reply = (text: string, overrides: Partial<Message> = {}): Message =>
  makeMessage(`a-${text}`, {
    stream_status: 'completed',
    last_seq: 5,
    content_render: { events: [{ type: 'assistant_text', text }] },
    ...overrides,
  });
const pageOf = (...items: Message[]) =>
  Response.json({ items, next_cursor: null, has_more: false });
const runningPage = () => pageOf(reply('server', { stream_status: 'in_progress' }));
const chat = (overrides: object = {}) =>
  Response.json({
    id: 'c1',
    title: 'The title',
    last_model_id: 'opus',
    last_permission_mode: 'plan',
    last_persona_name: PERSONA,
    archived_at: null,
    ...overrides,
  });
const failure = (status: number) => Response.json({ detail: 'failed' }, { status });

const OK: Record<string, Answer> = {
  [MODELS]: () =>
    Response.json(
      ['sonnet', 'opus'].map((model_id) => ({
        model_id,
        agent_kind: 'claude',
        thinking_modes: [],
        supports_fork: true,
      })),
    ),
  [SETTINGS]: () => Response.json({ personas: [{ name: PERSONA, content: '' }] }),
  [DETAIL]: () => chat(),
  [MESSAGES]: () => pageOf(reply('server')),
};
const ALL = Object.keys(OK);

const fetchMock = vi.fn<typeof fetch>();
const requests = (path: string, method = 'GET') =>
  fetchMock.mock.calls.filter(
    ([url, init]) =>
      new URL(String(url), location.href).pathname.endsWith(path) &&
      (init?.method ?? 'GET') === method,
  );
const recorded = () => {
  const stored = localStorage.getItem(RECORD);
  return stored && JSON.parse(stored);
};
const sent = () => requests(SEND, 'POST');
const sentField = (name: string) => (sent()[0][1]?.body as FormData).get(name);
const advance = (ms = 200) => act(() => vi.advanceTimersByTimeAsync(ms));

// Every read stays open until it is answered, or settled for good
let open: Record<string, ((response: Response) => void)[]>;
let settled: Record<string, Answer>;
async function answer(path: string, response: Answer = OK[path]) {
  const waiting = open[path] ?? [];
  open[path] = [];
  waiting.forEach((resolve) => resolve(response()));
  await advance();
}
async function answerAll(...paths: string[]) {
  for (const path of paths) await answer(path);
}
async function settle(path: string, response: Answer) {
  settled[path] = response;
  await answer(path, response);
  await advance(2000);
}

const composer = () => screen.getAllByLabelText<HTMLTextAreaElement>('Message input')[0];
const type = (value: string) => fireEvent.change(composer(), { target: { value } });
const button = () =>
  screen.getAllByRole<HTMLButtonElement>('button', {
    name: /^(send message|sending message|stop generating)$/i,
  })[0];
const isSpinning = () => button().getAttribute('aria-label') === 'Sending message';
const tap = () => fireEvent.click(button());
const pressEnter = () => fireEvent.keyDown(composer(), { key: 'Enter' });

// The POST never answers here, so this is the row the send itself added
function expectOwnMessageLast() {
  expect(screen.queryByText('copy')).toBeNull();
  const own = screen.getByText('hello');
  expect(screen.getByText('server').compareDocumentPosition(own)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
}

let navigate: NavigateFunction;
function CaptureNavigate() {
  navigate = useNavigate();
  return null;
}

async function openChat({ restored = false, strict = false } = {}) {
  const Mode = strict ? StrictMode : Fragment;
  render(
    <Mode>
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={[{ pathname: '/chat/c1', state: { restored } }]}>
          <CaptureNavigate />
          <Routes>
            <Route path="/chat/:chatId" element={<ChatPage />} />
            <Route path="/" element={<p>home</p>} />
          </Routes>
        </MemoryRouter>
        <Toaster />
      </QueryClientProvider>
    </Mode>,
  );
  await advance();
}

async function openAndSend(text = 'hello', options = {}) {
  await openChat(options);
  type(text);
  tap();
  await advance(0);
  expect(isSpinning()).toBe(true);
  expect(composer().value).toBe(text);
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('innerWidth', 1024);
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  open = {};
  settled = {};
  fetchMock.mockReset();
  fetchMock.mockImplementation((url, init) => {
    const { pathname } = new URL(String(url), location.href);
    if (pathname.endsWith(SEND)) return new Promise(() => {});
    if (init?.method === 'POST' && pathname.endsWith(QUEUE)) {
      return Promise.resolve(Response.json({ id: 'q1', send_now_failed: false, started: false }));
    }
    if (pathname.endsWith('/status')) {
      return Promise.resolve(Response.json({ has_active_task: false }));
    }
    const path = [...ALL, SPLIT_DETAIL, SPLIT_MESSAGES].find((read) => pathname.endsWith(read));
    if (!path) return Promise.resolve(Response.json([]));
    if (settled[path]) return Promise.resolve(settled[path]());
    return new Promise((resolve) => (open[path] ??= []).push(resolve));
  });
  vi.stubGlobal('fetch', fetchMock);
  toast.remove();
  queryClient.clear();
  localStorage.clear();
  unsentMessagesStorage.clear();
  chatStorage.removeEventId('c1');
  turnStartsByChat.clear();
  useStreamStore.setState({ activeStreams: new Map(), activeStreamMetadata: [] });
  useMessageQueueStore.setState({ queues: new Map() });
  useDraftStore.setState({ drafts: {}, resends: {}, returnTickets: new Set() });
  useChatSettingsStore.setState({ personaByChat: {}, permissionModeByChat: {} });
  useAuthStore.setState({ isAuthenticated: true });
  useUIStore.getState().resetWorkspace();
  useUIStore.setState({ composerSelectionsByChat: {} });
  useLaunchGateStore.setState({ settled: true });
  await authStorage.setTokens(`h.${btoa(JSON.stringify({ sub: 'user-A' }))}.s`, 'refresh');
  savedChatsStorage.clear();
  savedChatsStorage.write([{ id: 'c1', savedAt: Date.now(), items: [reply('copy')] }]);
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a message sent while a copy shows', () => {
  it.each([
    { entry: 'a click', send: tap },
    { entry: 'Enter', send: pressEnter },
    { entry: 'a form submit', send: () => fireEvent.submit(composer().closest('form')!) },
  ])('goes out once after every answer, sent by $entry', async ({ send }) => {
    await openChat();
    type('hello');
    send();
    await answerAll(MODELS, SETTINGS, DETAIL);
    expect(isSpinning()).toBe(true);
    expect(composer().value).toBe('hello');
    expect(sent()).toHaveLength(0);
    await answer(MESSAGES);
    expect(sent()).toHaveLength(1);
    expect(sentField('prompt')).toBe('hello');
    expect(composer().value).toBe('');
    await advance(5000);
    expect(sent()).toHaveLength(1);
  });

  it.each([{ strict: false }, { strict: true }])(
    'goes out once after a double tap, StrictMode $strict',
    async ({ strict }) => {
      const release = vi.fn();
      useLaunchGateStore.setState({ release });
      await openAndSend('hello', { strict });
      tap();
      expect(release).toHaveBeenCalledTimes(1);
      expect(isSpinning()).toBe(true);
      await answerAll(...ALL);
      await advance(5000);
      expect(sent()).toHaveLength(1);
      useLaunchGateStore.setState(useLaunchGateStore.getInitialState());
    },
  );

  it('lands below the server’s messages, the copy gone, when they answer last', async () => {
    await openAndSend();
    await answerAll(MODELS, SETTINGS, DETAIL, MESSAGES);
    expectOwnMessageLast();
  });

  it('carries the chat’s model and permission mode when the detail answers last', async () => {
    await openAndSend();
    await answerAll(MODELS, SETTINGS, MESSAGES);
    expect(sent()).toHaveLength(0);
    await answer(DETAIL);
    expect(sentField('model_id')).toBe('opus');
    expect(sentField('permission_mode')).toBe('plan');
    expectOwnMessageLast();
  });

  it.each([{ last: MODELS }, { last: SETTINGS }])('waits for $last', async ({ last }) => {
    await openAndSend();
    await answerAll(...ALL.filter((path) => path !== last));
    expect(sent()).toHaveLength(0);
    await answer(last);
    expect(sent()).toHaveLength(1);
    expect(sentField('selected_persona_name')).toBe(PERSONA);
    expectOwnMessageLast();
  });

  it('requests the models and settings at the tap during a launch', async () => {
    useLaunchGateStore.setState({ settled: false });
    await openChat();
    type('hello');
    expect([...requests(MODELS), ...requests(SETTINGS)]).toHaveLength(0);
    tap();
    await advance(0);
    expect(requests(MODELS)).toHaveLength(1);
    expect(requests(SETTINGS)).toHaveLength(1);
  });

  it.each([
    { edit: 'the text', change: () => type('hello there') },
    {
      edit: 'a file',
      change: () =>
        useDraftStore.getState().updateDraft('c1', (draft) => ({ ...draft, files: [] })),
    },
    { edit: 'a chip', change: () => useUIStore.getState().removeComposerSelection('c1', 0) },
  ])('is cancelled by editing $edit', async ({ change }) => {
    const files = [new File(['x'], 'notes.txt')];
    useDraftStore.getState().updateDraft('c1', () => ({ text: '', files }));
    useUIStore.getState().addComposerSelection('c1', { kind: 'chat', text: 'quoted' });
    await openAndSend();
    act(change);
    expect(isSpinning()).toBe(false);
    await answerAll(...ALL);
    expect(sent()).toHaveLength(0);
  });

  it('joins the queue when the newest reply is running', async () => {
    await openAndSend();
    await answerAll(MODELS, SETTINGS, DETAIL);
    await answer(MESSAGES, runningPage);
    expect(requests(QUEUE, 'POST')).toHaveLength(1);
    expect(sent()).toHaveLength(0);
  });

  it('stays in the composer, its spinner gone, when it is a side question the chat refuses', async () => {
    await openAndSend('/btw why?');
    await answerAll(...ALL);
    await advance(2000);
    expect(screen.queryAllByText(/^Side questions need/)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(composer().value).toBe('/btw why?');
    expect(sent()).toHaveLength(0);
  });

  it('stops waiting when the messages fail while the detail hangs', async () => {
    await openAndSend();
    await settle(MESSAGES, () => failure(400));
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(composer().value).toBe('hello');
    expect(button().disabled).toBe(true);
  });

  it('stops waiting when the connection drops while the detail is read', async () => {
    await openAndSend();
    await answerAll(MODELS, SETTINGS, MESSAGES);
    onlineManager.setOnline(false);
    await answer(DETAIL, () => failure(502));
    await advance(2000);
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(composer().value).toBe('hello');
  });

  it('does not go out when Retry succeeds after a failure, until sent again', async () => {
    await openAndSend();
    await answerAll(MODELS, SETTINGS, DETAIL);
    await settle(MESSAGES, () => failure(400));
    settled[MESSAGES] = OK[MESSAGES];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(2000);
    expect(screen.getByText('server')).toBeTruthy();
    expect(sent()).toHaveLength(0);
    expect(composer().value).toBe('hello');
    tap();
    await advance(0);
    expect(sent()).toHaveLength(1);
  });

  it('can be accepted while a failed read is retried', async () => {
    await openAndSend();
    await answerAll(MODELS, SETTINGS, DETAIL);
    await settle(MESSAGES, () => failure(400));
    delete settled[MESSAGES];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance();
    tap();
    await advance(0);
    expect(isSpinning()).toBe(true);
    await answer(MESSAGES);
    expect(sent()).toHaveLength(1);
  });

  it.each([
    { draft: 'text, a file and a chip', text: 'hello', files: [new File(['x'], 'notes.txt')] },
    { draft: 'only a chip', text: '', files: [] },
  ])('is not sent again when the server already has it, with $draft', async ({ text, files }) => {
    const selection = { kind: 'chat', text: 'quoted' } as const;
    const prompt = buildComposerPrompt([selection], text, files);
    returnDraft('c1', { text, files, selections: [selection] }, { id: 'lost', prompt });
    await openChat();
    tap();
    await answerAll(MODELS, SETTINGS, DETAIL);
    expect(isSpinning()).toBe(true);
    const original = makeMessage('lost', {
      role: 'user',
      content_text: 'hello',
      content_render: { events: [{ type: 'user_text', text: 'hello' }] },
    });
    await answer(MESSAGES, () =>
      pageOf(reply('server', { stream_status: 'in_progress' }), original),
    );
    await advance(5000);
    expect([...sent(), ...requests(QUEUE, 'POST')]).toHaveLength(0);
    expect(screen.getAllByText('hello')).toHaveLength(1);
    expect(composer().value).toBe('');
    expect(useUIStore.getState().composerSelectionsByChat.c1 ?? []).toEqual([]);
    const { drafts, resends, returnTickets } = useDraftStore.getState();
    expect({ drafts, resends, returnTickets }).toEqual({
      drafts: {},
      resends: {},
      returnTickets: new Set(),
    });
  });

  it('stops waiting when the models can’t be read offline', async () => {
    useLaunchGateStore.setState({ settled: false });
    queryClient.setQueryData(queryKeys.machine.settings(LOCAL_MACHINE_ID), { personas: [] });
    await openChat();
    type('hello');
    onlineManager.setOnline(false);
    tap();
    await advance();
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(composer().value).toBe('hello');
  });

  it('is not accepted by Enter in an empty composer', async () => {
    await openChat();
    const release = vi.fn();
    useLaunchGateStore.setState({ release });
    pressEnter();
    expect(release).not.toHaveBeenCalled();
    expect(isSpinning()).toBe(false);
    await answerAll(...ALL);
    expect(sent()).toHaveLength(0);
    useLaunchGateStore.setState(useLaunchGateStore.getInitialState());
  });

  it.each([{ restored: false }, { restored: true }])(
    'does not go out when the chat turns out archived, restored $restored',
    async ({ restored }) => {
      await openAndSend('hello', { restored });
      await answerAll(MODELS, SETTINGS, MESSAGES);
      await answer(DETAIL, () => chat({ archived_at: '2026-01-01T00:00:00Z' }));
      expect(screen.queryAllByText(ARCHIVED)).toHaveLength(1);
      expect(screen.queryAllByText(ANY_UNSENT)).toHaveLength(1);
      expect(sent()).toHaveLength(0);
      expect(useDraftStore.getState().drafts.c1.text).toBe('hello');
      expect(screen.queryByText('home') !== null).toBe(restored);
    },
  );

  it('stays in its chat when the user leaves', async () => {
    await openAndSend();
    act(() => void navigate('/'));
    expect(screen.queryAllByText(LEFT)).toHaveLength(1);
    await answerAll(...ALL);
    act(() => void navigate('/chat/c1'));
    await advance();
    expect(composer().value).toBe('hello');
    expect(sent()).toHaveLength(0);
    expect(screen.queryAllByText(ANY_UNSENT)).toHaveLength(1);
  });

  it.each([
    { read: 'messages', path: MESSAGES, status: 403 },
    { read: 'detail', path: DETAIL, status: 404 },
  ])('can be copied when the chat’s $read answers $status', async ({ path, status }) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', Object.assign(navigator, { clipboard: { writeText } }));
    await openAndSend();
    await settle(path, () => failure(status));
    expect(screen.getByText('home')).toBeTruthy();
    expect(screen.queryAllByText(ANY_UNSENT)).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('can be copied when a split chat answers 404', async () => {
    const items = [reply('split', { chat_id: 'c2' })];
    savedChatsStorage.write([{ id: 'c2', savedAt: Date.now(), items }]);
    await openChat();
    act(() => useUIStore.getState().openChatInSplit('c2'));
    await advance();
    const input = screen.getByLabelText('split').querySelector('textarea')!;
    fireEvent.change(input, { target: { value: 'hello' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await settle(SPLIT_DETAIL, () => failure(404));
    expect(useUIStore.getState().splitChatIds).toEqual([]);
    expect(screen.queryAllByText(ANY_UNSENT)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy();
  });

  it.each([
    {
      state: 'after the messages failed',
      prepare: async () => {
        await openChat();
        await settle(MESSAGES, () => failure(400));
      },
    },
    {
      state: 'after an accepted message is cleared',
      prepare: async () => {
        await openAndSend();
        type('');
      },
    },
  ])('leaves Stop working with an empty composer $state', async ({ prepare }) => {
    await prepare();
    act(() =>
      useStreamStore.getState().addStream({
        id: 's1',
        chatId: 'c1',
        messageId: 'a-copy',
        startTime: 0,
        isActive: true,
      } as ActiveStream),
    );
    expect(button().getAttribute('aria-label')).toBe('Stop generating');
    tap();
    await advance(0);
    expect(requests('/chats/c1/stream', 'DELETE')).toHaveLength(1);
  });

  it('takes a voice recording without text along', async () => {
    const files = [new File(['x'], 'voice.mp3', { type: 'audio/mpeg' })];
    useDraftStore.getState().updateDraft('c1', () => ({ text: '', files }));
    await openAndSend('');
    await answerAll(...ALL);
    await advance(5000);
    expect(sent()).toHaveLength(1);
    expect((sentField('attached_files') as File).name).toBe('voice.mp3');
  });
});

describe('a message sent while the settings can’t be read', () => {
  it.each([{ persona: PERSONA }, { persona: 'Default' }])(
    'stays in the composer, and goes out at the next tap, persona $persona',
    async ({ persona }) => {
      await openAndSend();
      await answerAll(MODELS, MESSAGES);
      await answer(DETAIL, () => chat({ last_persona_name: persona }));
      await settle(SETTINGS, () => failure(400));
      expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
      expect(isSpinning()).toBe(false);
      expect(sent()).toHaveLength(0);

      delete settled[SETTINGS];
      tap();
      await advance();
      expect(isSpinning()).toBe(true);
      await answer(SETTINGS);
      expect(sent()).toHaveLength(1);
      expect(sentField('selected_persona_name')).toBe(persona);
    },
  );

  it('says so again when the reload fails too', async () => {
    await openAndSend();
    await answerAll(MODELS, MESSAGES, DETAIL);
    await settle(SETTINGS, () => failure(400));
    act(() => toast.remove());
    expect(screen.queryAllByText(UNREAD)).toHaveLength(0);
    tap();
    await advance(2000);
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(sent()).toHaveLength(0);
  });

  it('says so again when the connection drops during the reload', async () => {
    await openAndSend();
    await answerAll(MODELS, MESSAGES, DETAIL);
    await settle(SETTINGS, () => failure(400));
    act(() => toast.remove());
    delete settled[SETTINGS];
    tap();
    await advance();
    onlineManager.setOnline(false);
    await answer(SETTINGS, () => failure(502));
    await advance(2000);
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
  });

  it('is not accepted while they wait for the connection', async () => {
    await openChat();
    type('hello');
    await answerAll(MODELS, MESSAGES, DETAIL);
    await settle(SETTINGS, () => failure(400));
    onlineManager.setOnline(false);
    tap();
    await advance();
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
  });
});

describe('a message sent while a copy shows and older answers are cached', () => {
  const cacheDetail = async (updatedAt: number, overrides = {}) =>
    queryClient.setQueryData(queryKeys.chat('c1'), await chat(overrides).json(), { updatedAt });
  const cacheSettings = (updatedAt: number, personas: object[] = []) =>
    queryClient.setQueryData(
      queryKeys.machine.settings(LOCAL_MACHINE_ID),
      { personas },
      { updatedAt },
    );
  const cacheModels = (updatedAt: number) =>
    queryClient.setQueryData(
      queryKeys.machine.models(LOCAL_MACHINE_ID),
      [{ model_id: 'sonnet', agent_kind: 'claude', thinking_modes: [] }],
      { updatedAt },
    );
  const longAgo = () => Date.now() - 10 * 60 * 1000;
  const oldModel = { last_model_id: 'sonnet', last_permission_mode: 'default' };

  it('carries the model and permission mode of the detail being read again', async () => {
    await cacheDetail(longAgo(), oldModel);
    await openAndSend();
    await answerAll(MODELS, SETTINGS, MESSAGES);
    expect(sent()).toHaveLength(0);
    await answer(DETAIL);
    expect(sentField('model_id')).toBe('opus');
    expect(sentField('permission_mode')).toBe('plan');
    expectOwnMessageLast();
  });

  it('carries a persona that only the settings being read again have', async () => {
    cacheSettings(longAgo());
    await openAndSend();
    await answerAll(MODELS, DETAIL, MESSAGES);
    expect(sent()).toHaveLength(0);
    await answer(SETTINGS);
    expect(sentField('selected_persona_name')).toBe(PERSONA);
  });

  it('carries a model that only the list being read again has', async () => {
    cacheModels(longAgo());
    await openAndSend();
    await answerAll(SETTINGS, DETAIL, MESSAGES);
    expect(sent()).toHaveLength(0);
    await answer(MODELS);
    expect(sentField('model_id')).toBe('opus');
    expectOwnMessageLast();
  });

  it('offers Retry when the models can’t be read again, and goes out after it', async () => {
    cacheModels(longAgo());
    await openAndSend();
    await answerAll(SETTINGS, DETAIL, MESSAGES);
    await settle(MODELS, () => failure(400));
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(composer().value).toBe('hello');
    expect(sent()).toHaveLength(0);
    expect(screen.getByText("Couldn't load the models")).toBeTruthy();
    settled[MODELS] = OK[MODELS];
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await advance(2000);
    tap();
    await advance(0);
    expect(sentField('model_id')).toBe('opus');
  });

  it('shows no notice for models that can’t be read again later', async () => {
    await openChat();
    await answerAll(...ALL);
    act(
      () =>
        void queryClient.invalidateQueries({
          queryKey: queryKeys.machine.models(LOCAL_MACHINE_ID),
          exact: true,
        }),
    );
    await settle(MODELS, () => failure(400));
    expect(screen.queryByText("Couldn't load the models")).toBeNull();
    type('hello');
    tap();
    await advance(0);
    expect(sent()).toHaveLength(1);
  });

  it('goes out in a chat that was already known to be archived', async () => {
    await cacheDetail(longAgo(), { archived_at: '2026-01-01T00:00:00Z' });
    await openAndSend();
    await answerAll(MODELS, SETTINGS, MESSAGES);
    await answer(DETAIL, () => chat({ archived_at: '2026-01-01T00:00:00Z' }));
    expect(screen.queryAllByText(ANY_UNSENT)).toHaveLength(0);
    expect(sent()).toHaveLength(1);
  });

  it('reads settings again that grew old before a switch to the chat', async () => {
    // A finished reply would mount the stream actions, which read them again too
    const items = [reply('copy', { stream_status: 'in_progress' })];
    savedChatsStorage.write([{ id: 'c1', savedAt: Date.now(), items }]);
    await openChat();
    act(() => void navigate('/chat/c2'));
    await answer(SETTINGS, () => Response.json({ personas: [] }));
    await advance(60_000);
    act(() => void navigate('/chat/c1'));
    await advance();
    type('hello');
    tap();
    await answerAll(MODELS, DETAIL, MESSAGES);
    expect(sent()).toHaveLength(0);
    await answer(SETTINGS);
    expect(sentField('selected_persona_name')).toBe(PERSONA);
  });

  it.each([
    { read: 'detail', path: DETAIL, cache: () => cacheDetail(longAgo(), oldModel) },
    { read: 'settings', path: SETTINGS, cache: () => cacheSettings(longAgo()) },
  ])('stays in the composer when the $read can’t be read again', async ({ path, cache }) => {
    await cache();
    await openAndSend();
    await answerAll(...ALL.filter((read) => read !== path));
    await settle(path, () => failure(400));
    expect(screen.queryAllByText(UNREAD)).toHaveLength(1);
    expect(isSpinning()).toBe(false);
    expect(composer().value).toBe('hello');
    expect(sent()).toHaveLength(0);
  });

  it('waits only for the messages when the rest is fresh, and for no later read', async () => {
    await cacheDetail(Date.now());
    cacheSettings(Date.now(), [{ name: PERSONA, content: '' }]);
    await openChat();
    await answerAll(MODELS, MESSAGES);
    expect([...requests(DETAIL), ...requests(SETTINGS)]).toHaveLength(0);
    act(() => void queryClient.invalidateQueries({ queryKey: queryKeys.chat('c1'), exact: true }));
    await advance();
    expect(requests(DETAIL)).toHaveLength(1);
    type('hello');
    tap();
    await advance(0);
    expect(sent()).toHaveLength(1);
  });
});

describe('a message sent in a chat without a copy', () => {
  beforeEach(() => savedChatsStorage.clear());

  it('goes out while the detail is pending', async () => {
    await openChat();
    await answerAll(MODELS, MESSAGES);
    type('hello');
    tap();
    await advance(0);
    expect(sent()).toHaveLength(1);
  });

  it('goes to the chat, not its queue, before the running reply is attached', async () => {
    await openChat();
    await answerAll(MODELS, DETAIL);
    type('hello');
    open[MESSAGES].forEach((resolve) => resolve(runningPage()));
    await advance(50);
    pressEnter();
    await advance(0);
    expect(sent()).toHaveLength(1);
    expect(requests(QUEUE, 'POST')).toHaveLength(0);
  });
});

describe('the record of an accepted message', () => {
  it.each([
    {
      ending: 'it goes out',
      end: () => answerAll(...ALL),
    },
    {
      ending: 'it joins the queue',
      end: async () => {
        await answerAll(MODELS, SETTINGS, DETAIL);
        await answer(MESSAGES, runningPage);
      },
    },
    {
      ending: 'the server already has it',
      end: async () => {
        await answerAll(MODELS, SETTINGS, DETAIL);
        await answer(MESSAGES, () => pageOf(makeMessage('lost', { role: 'user' })));
        expect(sent()).toHaveLength(0);
      },
    },
    { ending: 'its text is edited', end: async () => type('hello there') },
    {
      ending: 'a chip is added',
      end: async () =>
        act(() => useUIStore.getState().addComposerSelection('c1', { kind: 'chat', text: 'q' })),
    },
    { ending: 'the messages fail', end: () => settle(MESSAGES, () => failure(400)) },
    { ending: 'the settings fail', end: () => settle(SETTINGS, () => failure(400)) },
    { ending: 'the chat is gone', end: () => settle(DETAIL, () => failure(404)) },
    {
      ending: 'the chat is archived',
      end: () => answer(DETAIL, () => chat({ archived_at: '2026-01-01T00:00:00Z' })),
    },
    { ending: 'the user leaves', end: async () => act(() => void navigate('/')) },
  ])('is removed when $ending', async ({ end }) => {
    const draft = { text: 'hello', files: [], selections: [] };
    returnDraft('c1', draft, { id: 'lost', prompt: 'hello' });
    await openAndSend();
    expect(recorded()).toEqual({ accountId: 'user-A', texts: { c1: 'hello' } });
    await end();
    expect(recorded()).toBeNull();
  });

  it('keeps the other chat’s text when one of two ends', async () => {
    const items = [reply('split', { chat_id: 'c2' })];
    savedChatsStorage.write([
      ...savedChatsStorage.read(),
      { id: 'c2', savedAt: Date.now(), items },
    ]);
    await openAndSend();
    act(() => useUIStore.getState().openChatInSplit('c2'));
    await advance();
    const input = screen.getByLabelText('split').querySelector('textarea')!;
    fireEvent.change(input, { target: { value: 'other' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(recorded().texts).toEqual({ c1: 'hello', c2: 'other' });
    type('hello there');
    expect(recorded().texts).toEqual({ c2: 'other' });
  });
});
