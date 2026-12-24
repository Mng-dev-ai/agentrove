// @vitest-environment jsdom

import { useState, type FormEvent } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'react-hot-toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Input } from './Input';
import { isSendDisabled, type InputState } from './InputContext';
import { ChatProvider } from '@/contexts/ChatContext';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { chatService } from '@/services/chatService';
import { queueService } from '@/services/queueService';
import { useAuthStore } from '@/store/authStore';
import { useMessageQueueStore } from '@/store/messageQueueStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { videoUploadState } from '@/utils/videoUpload';

const { putBlob } = vi.hoisted(() => ({ putBlob: vi.fn() }));

vi.mock('@/services/queueService', () => ({
  queueService: {
    queueMessage: vi.fn(() =>
      Promise.resolve({ id: 'queued-id', send_now_failed: false, started: false }),
    ),
  },
}));
vi.mock('@/services/settingsService', () => ({
  settingsService: { getSettings: () => Promise.resolve({ auto_steer_queued_messages: false }) },
}));
vi.mock('@/services/chatService', () => ({
  chatService: { getChat: () => new Promise(() => {}), enhancePrompt: vi.fn() },
}));

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getMachineClient: () => ({
    post: vi.fn().mockResolvedValue({ upload_id: 'up1.mp4', chunk_size: 1024 }),
    putBlob,
    delete: vi.fn().mockResolvedValue(null),
  }),
}));

vi.mock('./InputControls', () => ({ ComposerFooter: () => null, ModelControls: () => null }));

function Composer({
  isStreaming,
  isLoading = false,
  selectedModelId = 'claude-x',
  attachedFiles = null,
  sendHeld,
  onSubmit,
  onStopStream,
}: {
  isStreaming: boolean;
  isLoading?: boolean;
  selectedModelId?: string;
  attachedFiles?: File[] | null;
  sendHeld?: boolean;
  onSubmit: (e: FormEvent) => void;
  onStopStream: () => void;
}) {
  const [message, setMessage] = useState('');
  return (
    <QueryClientProvider client={queryClient}>
      <ChatProvider chatId="chat-1">
        <Input
          message={message}
          setMessage={setMessage}
          onSubmit={onSubmit}
          onStopStream={onStopStream}
          isLoading={isLoading}
          isStreaming={isStreaming}
          selectedModelId={selectedModelId}
          onModelChange={vi.fn()}
          chatId="chat-1"
          attachedFiles={attachedFiles}
          sendHeld={sendHeld}
        />
      </ChatProvider>
      <Toaster />
    </QueryClientProvider>
  );
}

function renderComposer(props: {
  isStreaming: boolean;
  isLoading?: boolean;
  selectedModelId?: string;
  attachedFiles?: File[];
  sendHeld?: boolean;
}) {
  const onSubmit = vi.fn((e: FormEvent) => e.preventDefault());
  const onStopStream = vi.fn();
  render(<Composer {...props} onSubmit={onSubmit} onStopStream={onStopStream} />);
  const textbox = screen.getByLabelText<HTMLTextAreaElement>('Message input');
  const send = (text: string) => {
    fireEvent.change(textbox, { target: { value: text } });
    fireEvent.keyDown(textbox, { key: 'Enter' });
  };
  return { onSubmit, onStopStream, textbox, send };
}

function stubVideoUpload() {
  vi.stubGlobal(
    'URL',
    Object.assign(URL, { createObjectURL: () => 'blob:video', revokeObjectURL: () => {} }),
  );
  queryClient.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), {
    instance_id: 'i1',
    capabilities: ['video_attachments'],
    max_video_size: 1024,
  });
  let finishUpload = () => {};
  putBlob.mockReturnValue(new Promise<void>((resolve) => (finishUpload = resolve)));
  return () => finishUpload();
}

describe('Input send/queue path', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    useAuthStore.setState({ isAuthenticated: false });
    useMessageQueueStore.setState({ queues: new Map() });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    queryClient.clear();
    vi.mocked(queueService.queueMessage).mockClear();
    putBlob.mockReset();
  });

  it('submits the message on Enter when the agent is idle', () => {
    const { onSubmit, send } = renderComposer({ isStreaming: false });
    send('hello world');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(queueService.queueMessage).not.toHaveBeenCalled();
  });

  it('queues the message and clears the draft while a response is streaming', async () => {
    const { onSubmit, textbox, send } = renderComposer({ isStreaming: true });
    send('hello world');

    expect(textbox.value).toBe('');
    await waitFor(() =>
      expect(useMessageQueueStore.getState().getQueue('chat-1')).toEqual([
        expect.objectContaining({ id: 'queued-id', content: 'hello world', synced: true }),
      ]),
    );
    expect(queueService.queueMessage).toHaveBeenCalledWith(
      'chat-1',
      'hello world',
      'claude-x',
      expect.anything(),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('keeps the draft and shows an error instead of queuing when no model is selected', async () => {
    const { onSubmit, textbox, send } = renderComposer({ isStreaming: true, selectedModelId: '' });
    send('hello world');

    expect(await screen.findByText('Please select an AI model')).toBeTruthy();
    expect(textbox.value).toBe('hello world');
    expect(queueService.queueMessage).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it.each([{ isStreaming: false }, { isStreaming: true }])(
    'keeps the draft on Enter until its enhancement arrives (%o)',
    async ({ isStreaming }) => {
      let finishEnhancing!: (text: string) => void;
      vi.mocked(chatService.enhancePrompt).mockReturnValue(
        new Promise((resolve) => (finishEnhancing = resolve)),
      );
      const { onSubmit, textbox, send } = renderComposer({ isStreaming });
      fireEvent.change(textbox, { target: { value: 'old' } });
      fireEvent.click(screen.getByLabelText('Enhance prompt'));
      await screen.findByLabelText('Enhancing prompt…');

      fireEvent.keyDown(textbox, { key: 'Enter' });
      expect(onSubmit).not.toHaveBeenCalled();
      expect(queueService.queueMessage).not.toHaveBeenCalled();
      expect(textbox.value).toBe('old');

      await act(async () => finishEnhancing('enhanced'));
      expect(textbox.value).toBe('enhanced');
      send('enhanced');
      if (isStreaming) {
        await waitFor(() => expect(queueService.queueMessage).toHaveBeenCalledTimes(1));
      } else {
        expect(onSubmit).toHaveBeenCalledTimes(1);
      }
    },
  );

  it('keeps the audio chip when the submit does not send', () => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:voice', revokeObjectURL: () => {} }),
    );
    const file = new File(['a'], 'voice.mp3', { type: 'audio/mpeg' });
    const { onSubmit } = renderComposer({ isStreaming: false, attachedFiles: [file] });
    fireEvent.click(screen.getByLabelText('Send message'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByText('voice.mp3')).toBeTruthy();
  });

  it('keeps Stop until a video without text is uploaded, then sends it', async () => {
    const finishUpload = stubVideoUpload();
    const video = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
    const { onStopStream } = renderComposer({ isStreaming: true, attachedFiles: [video] });
    await waitFor(() => expect(putBlob).toHaveBeenCalledTimes(1));
    const stop = screen.getByLabelText<HTMLButtonElement>('Stop generating');
    expect(stop.disabled).toBe(false);
    fireEvent.click(stop);
    expect(onStopStream).toHaveBeenCalledTimes(1);
    expect(queueService.queueMessage).not.toHaveBeenCalled();

    await act(async () => finishUpload());
    const send = screen.getByLabelText<HTMLButtonElement>('Send message');
    expect(send.disabled).toBe(false);
    fireEvent.click(send);

    await waitFor(() =>
      expect(queueService.queueMessage).toHaveBeenCalledWith(
        'chat-1',
        'Video message',
        'claude-x',
        expect.objectContaining({ files: [video], sendNow: false }),
      ),
    );
  });

  it.each(['uploading', 'failed'])(
    'does not stop on Enter while a video without text is %s',
    async (status) => {
      stubVideoUpload();
      if (status === 'failed') putBlob.mockRejectedValue(new Error('Upload failed'));
      const video = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
      const { onStopStream, textbox } = renderComposer({
        isStreaming: true,
        attachedFiles: [video],
      });
      await waitFor(() => expect(putBlob).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(videoUploadState(video)?.status).toBe(status));

      fireEvent.keyDown(textbox, { key: 'Enter' });
      expect(onStopStream).not.toHaveBeenCalled();
      expect(queueService.queueMessage).not.toHaveBeenCalled();
      expect(videoUploadState(video)?.status).toBe(status);
      expect(screen.getByText('clip.mp4')).toBeTruthy();
    },
  );

  it('stops on Enter and on click with an empty composer', () => {
    const { onStopStream, textbox } = renderComposer({ isStreaming: true });
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onStopStream).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('Stop generating'));
    expect(onStopStream).toHaveBeenCalledTimes(2);
  });

  it('stops a running turn while Send is held, and neither sends nor queues', () => {
    const { onSubmit, onStopStream, send } = renderComposer({ isStreaming: true, sendHeld: true });
    fireEvent.click(screen.getByLabelText('Stop generating'));
    expect(onStopStream).toHaveBeenCalledTimes(1);

    send('hello');
    expect(screen.getByLabelText('Sending message')).toBeTruthy();
    expect(onStopStream).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(queueService.queueMessage).not.toHaveBeenCalled();
  });

  it('does not stop the starting turn on a second Enter right after sending', () => {
    const { onStopStream, textbox } = renderComposer({ isStreaming: false, isLoading: true });
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onStopStream).not.toHaveBeenCalled();
  });

  it('stops a starting turn on click', () => {
    const { onStopStream } = renderComposer({ isStreaming: false, isLoading: true });
    fireEvent.click(screen.getByLabelText('Stop generating'));
    expect(onStopStream).toHaveBeenCalledTimes(1);
  });

  it('neither sends nor stops with a recording while a video is uploading', async () => {
    stubVideoUpload();
    const recording = new File(['a'], 'voice.mp3', { type: 'audio/mpeg' });
    const video = new File(['v'], 'clip.mp4', { type: 'video/mp4' });
    const { onStopStream, textbox } = renderComposer({
      isStreaming: true,
      attachedFiles: [recording, video],
    });
    await waitFor(() => expect(putBlob).toHaveBeenCalledTimes(1));

    expect(screen.getByLabelText<HTMLButtonElement>('Send message').disabled).toBe(true);
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onStopStream).not.toHaveBeenCalled();
    expect(queueService.queueMessage).not.toHaveBeenCalled();
  });

  it('does not submit or queue an empty draft', () => {
    const { onSubmit, send } = renderComposer({ isStreaming: false });
    send('   ');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(queueService.queueMessage).not.toHaveBeenCalled();
  });
});

describe('isSendDisabled while the recorder is not idle', () => {
  it.each([
    { turn: 'no', isStreaming: false, isLoading: false, hasContent: true, disabled: true },
    { turn: 'a running', isStreaming: true, isLoading: false, hasContent: false, disabled: false },
    { turn: 'a starting', isStreaming: false, isLoading: true, hasContent: true, disabled: false },
  ])('returns $disabled with $turn turn', ({ disabled, ...turn }) => {
    const state = {
      ...turn,
      recorder: { state: { status: 'requesting' } },
    } as unknown as InputState;
    expect(isSendDisabled(state)).toBe(disabled);
  });
});
