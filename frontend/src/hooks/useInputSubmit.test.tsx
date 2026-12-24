// @vitest-environment jsdom

import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useRef, type FormEvent, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AgentKind, Chat, Model } from '@/types/chat.types';
import type { UserSettings } from '@/types/user.types';

const { queueMessage } = vi.hoisted(() => ({ queueMessage: vi.fn() }));

vi.mock('@/services/chatService', () => ({
  chatService: { getChat: vi.fn().mockResolvedValue({ id: 'chat-1' }) },
}));
vi.mock('@/services/queueService', () => ({ queueService: { queueMessage } }));
vi.mock('@/hooks/useVoiceRecorder', () => ({
  useVoiceRecorder: () => ({ state: { status: 'requesting' } }),
}));
vi.mock('@/utils/sideQuestion', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/sideQuestion')>()),
  startSideQuestion: vi.fn(),
}));

import { useInputState } from './useInputState';
import { useInputSubmit } from './useInputSubmit';
import { useInputContext } from './useInputContext';
import { InputProvider } from '@/components/chat/message-input/InputProvider';
import { ChatProvider } from '@/contexts/ChatContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { queryClient as appQueryClient } from '@/lib/queryClient';
import { useChatSettingsStore } from '@/store/chatSettingsStore';
import { returnDraft, useDraftStore } from '@/store/draftStore';
import { forgetChat } from '@/store/forgetChat';
import { useMessageQueueStore } from '@/store/messageQueueStore';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { startSideQuestion } from '@/utils/sideQuestion';

const testQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={testQueryClient}>{children}</QueryClientProvider>
);

const selection: ComposerSelection = { kind: 'chat', text: 'quoted' };
const forkableChat = {
  id: 'chat-1',
  parent_chat_id: null,
  channel_id: null,
  session_agent_kind: 'claude',
  last_model_id: 'sonnet',
} as Chat;
const forkableModel: Model = {
  model_id: 'sonnet',
  name: 'Sonnet',
  agent_kind: 'claude',
  context_window: null,
  thinking_modes: [],
  supports_fork: true,
};

function makeOptions(overrides: Partial<Parameters<typeof useInputSubmit>[0]> = {}) {
  return {
    disabled: false,
    sendHeld: false,
    sendFailure: null,
    prepareSend: () => true,
    isReplying: false,
    hasContent: true,
    onSubmit: vi.fn(),
    isEnhancing: false,
    isRecording: false,
    videosReady: true,
    isStreaming: false,
    onStopStream: vi.fn(),
    isLoading: false,
    chatId: 'chat-1',
    chat: undefined,
    chatModel: undefined,
    selectedModelId: 'model-1',
    selectedModel: undefined,
    agentKind: 'claude' as AgentKind,
    personas: [],
    attachedSelections: [],
    attachedFiles: null,
    messageRef: { current: 'hello' },
    setMessage: vi.fn(),
    onAttach: vi.fn(),
    formRef: { current: null },
    textareaRef: { current: null },
    handleMentionKeyDown: vi.fn(() => false),
    handleSlashCommandKeyDown: vi.fn(() => false),
    ...overrides,
  } satisfies Parameters<typeof useInputSubmit>[0];
}

function render(overrides: Partial<Parameters<typeof useInputSubmit>[0]> = {}) {
  const opts = makeOptions(overrides);
  const { result } = renderHook(() => useInputSubmit(opts), { wrapper });
  return { opts, result };
}

type SubmitOptions = Parameters<typeof useInputSubmit>[0];

function useSubmitWithDraft(opts: SubmitOptions) {
  const draft = useInputState({ chatId: 'chat-1' });
  const messageRef = useRef(draft.inputMessage);
  messageRef.current = draft.inputMessage;
  const submit = useInputSubmit({
    ...opts,
    messageRef,
    setMessage: draft.setInputMessage,
    attachedFiles: draft.inputFiles,
    onAttach: draft.setInputFiles,
  });
  return { ...draft, submit };
}

function renderWithDraft(opts: SubmitOptions, text: string, files: File[]) {
  useDraftStore.getState().updateDraft('chat-1', () => ({ text, files }));
  return renderHook(() => useSubmitWithDraft(opts), { wrapper });
}

async function queueThatFailsLater() {
  let failQueue!: (error: Error) => void;
  queueMessage.mockReturnValue(
    new Promise((_, reject) => {
      failQueue = reject;
    }),
  );
  const sent = new File(['a'], 'sent.png', { type: 'image/png' });
  const { result } = renderWithDraft(makeOptions({ isStreaming: true }), 'failed', [sent]);
  act(() => result.current.submit.submitOrStop());
  await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1));
  expect(result.current.inputMessage).toBe('');
  expect(result.current.inputFiles).toEqual([]);
  return { result, failQueue };
}

function fakeForm() {
  const requestSubmit = vi.fn();
  return { requestSubmit, formRef: { current: { requestSubmit } as unknown as HTMLFormElement } };
}

function keyDown(
  key: string,
  { shiftKey = false, metaKey = false, isComposing = false, keyCode = 0 } = {},
) {
  return {
    key,
    shiftKey,
    metaKey,
    keyCode,
    nativeEvent: { isComposing },
    preventDefault: vi.fn(),
  } as unknown as React.KeyboardEvent<Element>;
}

const queuedContents = () =>
  (useMessageQueueStore.getState().queues.get('chat-1') ?? []).map((m) => m.content);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  testQueryClient.clear();
  appQueryClient.setQueryData(queryKeys.machine.settings(LOCAL_MACHINE_ID), {
    auto_steer_queued_messages: false,
  } as UserSettings);
  queueMessage.mockResolvedValue({ id: 'queued-id', send_now_failed: false, started: false });
  useMessageQueueStore.setState({ queues: new Map() });
  useUIStore.setState({ composerSelectionsByChat: {} });
  useDraftStore.setState({ drafts: {}, resends: {}, returnTickets: new Set() });
  useChatSettingsStore.setState({ worktreeByChat: {}, worktreeBaseBranchByChat: {} });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubTouchOnly() {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({ matches: query === '(hover: none) and (pointer: coarse)' })),
  );
}

describe('useInputSubmit — submitOrStop stop paths', () => {
  it('stops the stream when streaming with an empty composer', () => {
    const { opts, result } = render({ isStreaming: true, hasContent: false });
    act(() => result.current.submitOrStop());
    expect(opts.onStopStream).toHaveBeenCalledTimes(1);
    expect(queueMessage).not.toHaveBeenCalled();
  });

  it('stops the pending start when loading', () => {
    const { opts, result } = render({ isLoading: true, hasContent: false });
    act(() => result.current.submitOrStop());
    expect(opts.onStopStream).toHaveBeenCalledTimes(1);
  });
});

describe('useInputSubmit — Enter while a turn is starting', () => {
  it('keeps the text without stopping, sending or queuing', () => {
    const opts = makeOptions({ isLoading: true });
    const { result } = renderWithDraft(opts, 'follow-up', []);
    act(() => result.current.submit.handleKeyDown(keyDown('Enter')));
    expect(opts.onStopStream).not.toHaveBeenCalled();
    expect(opts.onSubmit).not.toHaveBeenCalled();
    expect(queueMessage).not.toHaveBeenCalled();
    expect(result.current.inputMessage).toBe('follow-up');
  });

  it.each([
    { isRecording: true, isLoading: true },
    { videosReady: false, isLoading: true },
  ])('neither stops nor submits (%o)', (state) => {
    const { requestSubmit, formRef } = fakeForm();
    const { opts, result } = render({ formRef, ...state });
    act(() => result.current.handleKeyDown(keyDown('Enter')));
    expect(opts.onStopStream).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();
    expect(opts.onSubmit).not.toHaveBeenCalled();
  });
});

describe('useInputSubmit — submitOrStop queue path', () => {
  it('threads the per-chat worktree and base branch into the queued options', async () => {
    useChatSettingsStore.getState().setWorktree('chat-1', true);
    useChatSettingsStore.getState().setWorktreeBaseBranch('chat-1', 'develop');
    const { result } = render({ isStreaming: true });
    act(() => result.current.submitOrStop());

    await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1));
    expect(queueMessage.mock.calls[0][3]).toMatchObject({ worktree: true, baseBranch: 'develop' });
  });

  it('folds attached selections into the queued message and clears the chips', async () => {
    useUIStore.getState().addComposerSelection('chat-1', selection);
    const { result } = render({ isStreaming: true, attachedSelections: [selection] });
    act(() => result.current.submitOrStop());

    expect(useUIStore.getState().composerSelectionsByChat['chat-1']).toEqual([]);
    await waitFor(() => expect(queuedContents()).toHaveLength(1));
    expect(queuedContents()[0]).toContain('quoted');
    expect(queuedContents()[0]).toMatch(/hello$/);
  });

  it('restores a failed add ahead of text and files added while the queue request ran', async () => {
    const added = new File(['b'], 'added.png', { type: 'image/png' });
    const { result, failQueue } = await queueThatFailsLater();
    act(() => {
      result.current.setInputMessage('newer');
      result.current.setInputFiles((current) => [...current, added]);
    });
    await act(async () => failQueue(new Error('queue failed')));

    expect(result.current.inputMessage).toBe('failed\n\nnewer');
    expect(result.current.inputFiles.map((file) => file.name)).toEqual(['sent.png', 'added.png']);
  });

  it('does not restore a failed add to a chat deleted meanwhile', async () => {
    const { failQueue } = await queueThatFailsLater();
    act(() => forgetChat('chat-1'));
    await act(async () => failQueue(new Error('queue failed')));

    expect(useDraftStore.getState().drafts).toEqual({});
  });

  it('restores a failed add when only another chat was deleted meanwhile', async () => {
    const { result, failQueue } = await queueThatFailsLater();
    act(() => forgetChat('chat-2'));
    await act(async () => failQueue(new Error('queue failed')));

    expect(result.current.inputMessage).toBe('failed');
    expect(result.current.inputFiles.map((file) => file.name)).toEqual(['sent.png']);
  });

  it('drops the message id of a returned draft when it is queued instead', async () => {
    returnDraft(
      'chat-1',
      { text: '', files: [], selections: [selection] },
      { id: 'u1', prompt: 'quoted' },
    );
    const { result } = render({ isStreaming: true, attachedSelections: [selection] });
    act(() => result.current.submitOrStop());

    await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1));
    expect(useDraftStore.getState().resends).toEqual({});
  });
});

describe('useInputSubmit — with a video attached', () => {
  it.each([
    { name: 'clip.mp4', sendNow: false },
    { name: 'shot.png', sendNow: true },
  ])('queues $name with sendNow $sendNow when auto-steer is on', async ({ name, sendNow }) => {
    appQueryClient.setQueryData(queryKeys.machine.settings(LOCAL_MACHINE_ID), {
      auto_steer_queued_messages: true,
    } as UserSettings);
    const { result } = render({ isStreaming: true, attachedFiles: [new File(['x'], name)] });
    act(() => result.current.submitOrStop());

    await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1));
    expect(queueMessage.mock.calls[0][3]).toMatchObject({ sendNow });
  });

  it('ignores Enter until the video is uploaded but still stops the agent on click', () => {
    const { requestSubmit, formRef } = fakeForm();
    const { result } = render({ formRef, videosReady: false });
    act(() => result.current.handleKeyDown(keyDown('Enter')));
    expect(requestSubmit).not.toHaveBeenCalled();

    const streaming = render({ videosReady: false, isStreaming: true, hasContent: false });
    act(() => streaming.result.current.handleKeyDown(keyDown('Enter')));
    expect(streaming.opts.onStopStream).not.toHaveBeenCalled();
    act(() =>
      streaming.result.current.handleSendClick({
        preventDefault: vi.fn(),
      } as unknown as React.MouseEvent),
    );
    expect(streaming.opts.onStopStream).toHaveBeenCalledTimes(1);
  });
});

describe('useInputSubmit — submitOrStop send path', () => {
  it('falls back to a synthetic submit event when there is no form', () => {
    const { opts, result } = render();
    act(() => result.current.submitOrStop());
    expect(opts.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('does nothing when disabled and not streaming', () => {
    const { opts, result } = render({ disabled: true });
    act(() => result.current.submitOrStop());
    expect(opts.onSubmit).not.toHaveBeenCalled();
    expect(opts.onStopStream).not.toHaveBeenCalled();
  });
});

describe('useInputSubmit — while recording', () => {
  it('ignores Enter with text', () => {
    const { requestSubmit, formRef } = fakeForm();
    const { opts, result } = render({ formRef, isRecording: true });
    act(() => result.current.handleKeyDown(keyDown('Enter')));
    act(() => result.current.handleSubmit({ preventDefault: vi.fn() } as unknown as FormEvent));
    expect(requestSubmit).not.toHaveBeenCalled();
    expect(opts.onSubmit).not.toHaveBeenCalled();
  });

  it('still stops a running turn on Enter', () => {
    const { opts, result } = render({ isRecording: true, isStreaming: true, hasContent: false });
    act(() => result.current.handleKeyDown(keyDown('Enter')));
    expect(opts.onStopStream).toHaveBeenCalledTimes(1);
  });

  it('still stops a starting turn on click', () => {
    const { opts, result } = render({ isRecording: true, isLoading: true });
    act(() =>
      result.current.handleSendClick({ preventDefault: vi.fn() } as unknown as React.MouseEvent),
    );
    expect(opts.onStopStream).toHaveBeenCalledTimes(1);
  });
});

describe('useInputSubmit — while the microphone permission is pending', () => {
  it('does not send', () => {
    const onSubmit = vi.fn();
    const { result } = renderHook(() => useInputContext(), {
      wrapper: ({ children }) => (
        <QueryClientProvider client={testQueryClient}>
          <ChatProvider>
            <InputProvider
              message="hello"
              setMessage={vi.fn()}
              onSubmit={onSubmit}
              isLoading={false}
              selectedModelId="model-1"
              onModelChange={vi.fn()}
            >
              {children}
            </InputProvider>
          </ChatProvider>
        </QueryClientProvider>
      ),
    });
    act(() => result.current.actions.submitOrStop());
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('useInputSubmit — keyboard handling', () => {
  it('lets a mention-menu handler swallow Enter without submitting', () => {
    const { requestSubmit, formRef } = fakeForm();
    const { result } = render({ formRef, handleMentionKeyDown: vi.fn(() => true) });
    act(() => result.current.handleKeyDown(keyDown('Enter')));
    expect(requestSubmit).not.toHaveBeenCalled();
  });

  it('Shift+Enter inserts a newline (no submit)', () => {
    const { requestSubmit, formRef } = fakeForm();
    const { result } = render({ formRef });
    const e = keyDown('Enter', { shiftKey: true });
    act(() => result.current.handleKeyDown(e));
    expect(e.preventDefault).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();
  });

  it('on a touch-only device plain Enter inserts a newline and Cmd+Enter submits', () => {
    stubTouchOnly();
    const { requestSubmit, formRef } = fakeForm();
    const { result } = render({ formRef });
    const plain = keyDown('Enter');
    act(() => result.current.handleKeyDown(plain));
    expect(plain.preventDefault).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();

    act(() => result.current.handleKeyDown(keyDown('Enter', { metaKey: true })));
    expect(requestSubmit).toHaveBeenCalledTimes(1);
  });

  it('on a touch-only device Enter still selects an open mention', () => {
    stubTouchOnly();
    const { requestSubmit, formRef } = fakeForm();
    const handleMentionKeyDown = vi.fn((event: React.KeyboardEvent) => {
      event.preventDefault();
      return true;
    });
    const { result } = render({ formRef, handleMentionKeyDown });
    const e = keyDown('Enter');
    act(() => result.current.handleKeyDown(e));
    expect(handleMentionKeyDown).toHaveBeenCalledWith(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(1);
    expect(requestSubmit).not.toHaveBeenCalled();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'ignores Enter while an IME is composing (%o)',
    (composition) => {
      const { requestSubmit, formRef } = fakeForm();
      const handleMentionKeyDown = vi.fn(() => false);
      const { result } = render({ formRef, handleMentionKeyDown });
      act(() => result.current.handleKeyDown(keyDown('Enter', composition)));
      expect(handleMentionKeyDown).not.toHaveBeenCalled();
      expect(requestSubmit).not.toHaveBeenCalled();
    },
  );
});

describe('useInputSubmit — /btw side question', () => {
  it('asks on Enter while a turn is starting without stopping it', () => {
    vi.mocked(startSideQuestion).mockResolvedValue(undefined);
    const opts = makeOptions({ isLoading: true, chat: forkableChat, chatModel: forkableModel });
    const { result } = renderWithDraft(opts, '/btw where is retry?', []);
    act(() => result.current.submit.handleKeyDown(keyDown('Enter')));

    expect(startSideQuestion).toHaveBeenCalledTimes(1);
    expect(opts.onStopStream).not.toHaveBeenCalled();
  });

  it('keeps a file added to the composer while the side question was starting', async () => {
    let finishStart!: () => void;
    vi.mocked(startSideQuestion).mockReturnValue(
      new Promise<void>((resolve) => {
        finishStart = resolve;
      }),
    );
    const sent = new File(['a'], 'sent.png', { type: 'image/png' });
    const added = new File(['b'], 'added.png', { type: 'image/png' });
    const opts = makeOptions({
      chat: forkableChat,
      chatModel: forkableModel,
    });
    const { result } = renderWithDraft(opts, '/btw where is retry?', [sent]);
    act(() => result.current.submit.submitOrStop());
    act(() => result.current.setInputFiles((current) => [...current, added]));
    await act(async () => finishStart());

    expect(vi.mocked(startSideQuestion).mock.calls[0][1].attachedFiles).toEqual([sent]);
    expect(result.current.inputFiles.map((file) => file.name)).toEqual(['added.png']);
  });

  it('takes the files out of the composer at once and puts them back when it fails', async () => {
    let failStart!: (error: Error) => void;
    vi.mocked(startSideQuestion).mockReturnValue(
      new Promise<void>((_, reject) => {
        failStart = reject;
      }),
    );
    const sent = new File(['a'], 'clip.mp4', { type: 'video/mp4' });
    const opts = makeOptions({
      chat: forkableChat,
      chatModel: forkableModel,
    });
    const { result } = renderWithDraft(opts, '/btw where is retry?', [sent]);
    act(() => result.current.submit.submitOrStop());
    expect(result.current.inputFiles).toEqual([]);

    await act(async () => failStart(new Error('offline')));
    expect(result.current.inputFiles).toEqual([sent]);
    expect(result.current.inputMessage).toBe('/btw where is retry?');
  });

  it('does not put the files back in a chat deleted meanwhile', async () => {
    let failStart!: (error: Error) => void;
    vi.mocked(startSideQuestion).mockReturnValue(
      new Promise<void>((_, reject) => {
        failStart = reject;
      }),
    );
    const sent = new File(['a'], 'clip.mp4', { type: 'video/mp4' });
    const opts = makeOptions({ chat: forkableChat, chatModel: forkableModel });
    const { result } = renderWithDraft(opts, '/btw where is retry?', [sent]);
    act(() => result.current.submit.submitOrStop());
    act(() => forgetChat('chat-1'));
    await act(async () => failStart(new Error('offline')));

    expect(useDraftStore.getState().drafts).toEqual({});
  });
});
