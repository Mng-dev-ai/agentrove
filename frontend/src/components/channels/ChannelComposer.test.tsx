// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import type { Channel } from '@/types/channel.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { ChannelComposer } from './ChannelComposer';

const { mutateAsync, putBlob, queueMessage } = vi.hoisted(() => ({
  mutateAsync: vi.fn(),
  putBlob: vi.fn(),
  queueMessage: vi.fn(),
}));

vi.mock('@/hooks/useChatContext', () => ({ useChatContext: () => ({ fileStructure: [] }) }));
vi.mock('@/hooks/queries/useChannelQueries', () => ({
  usePostChannelMessageMutation: () => ({ mutateAsync, isPending: false }),
  useStopChannelMutation: () => ({ mutate: vi.fn() }),
}));

vi.mock('@/services/channelService', () => ({
  channelService: { queueMessage, getQueue: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@/hooks/queries/useSettingsQueries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/queries/useSettingsQueries')>()),
  fetchAutoSteerQueuedMessages: vi.fn().mockResolvedValue(true),
}));
vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  getMachineClient: () => ({
    post: vi.fn().mockResolvedValue({ upload_id: 'up1.mp4', chunk_size: 1024 }),
    putBlob,
    delete: vi.fn().mockResolvedValue(null),
  }),
}));

const CHANNEL = {
  id: 'ch1',
  name: 'team',
  anchor_chat_id: 'chat-m1',
  members: [{ id: 'm1', chat_id: 'chat-m1', model_id: 'model', display_name: 'Ada' }],
} as Channel;

function Composer({ isBusy }: { isBusy: boolean }) {
  const [draft, setDraft] = useState('');
  return (
    <ChannelComposer
      channel={CHANNEL}
      isBusy={isBusy}
      onSend={vi.fn()}
      draft={draft}
      setDraft={setDraft}
      disabled={false}
    />
  );
}

function renderComposer(text: string, isBusy = false) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(queryKeys.machine.instance(LOCAL_MACHINE_ID), {
    instance_id: 'i1',
    capabilities: ['video_attachments'],
    max_video_size: 1024,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <Composer isBusy={isBusy} />
    </QueryClientProvider>,
  );
  const textbox = screen.getByLabelText<HTMLTextAreaElement>('Message input');
  fireEvent.change(textbox, { target: { value: text, selectionStart: text.length } });
  return textbox;
}

describe('ChannelComposer Enter during IME composition', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    Element.prototype.scrollIntoView = vi.fn();
    mutateAsync.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('does not post on an Enter with keyCode 229', () => {
    const textbox = renderComposer('hello');
    fireEvent.keyDown(textbox, { key: 'Enter', keyCode: 229 });
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(textbox.value).toBe('hello');
  });

  it('does not pick a member from the open mention list on a composing Enter', () => {
    const textbox = renderComposer('@Ad');
    expect(screen.getByText('Ada')).toBeTruthy();
    fireEvent.keyDown(textbox, { key: 'Enter', isComposing: true });
    expect(textbox.value).toBe('@Ad');
    expect(mutateAsync).not.toHaveBeenCalled();
  });
});

describe('ChannelComposer Enter on a touch-only device', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(hover: none) and (pointer: coarse)',
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    mutateAsync.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('leaves plain Enter to the textarea and posts on Ctrl+Enter', () => {
    const textbox = renderComposer('hello');
    expect(fireEvent.keyDown(textbox, { key: 'Enter' })).toBe(true);
    expect(mutateAsync).not.toHaveBeenCalled();

    fireEvent.keyDown(textbox, { key: 'Enter', ctrlKey: true });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
  });
});

describe('ChannelComposer in a busy channel with auto-steer on', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.stubGlobal(
      'URL',
      Object.assign(class extends URL {}, {
        createObjectURL: () => 'blob:file',
        revokeObjectURL: vi.fn(),
      }),
    );
    putBlob.mockReset().mockResolvedValue({ complete: true });
    queueMessage.mockReset().mockResolvedValue({ id: 'q1', send_now_failed: false });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    { name: 'clip.mp4', type: 'video/mp4', sendNow: false },
    { name: 'shot.png', type: 'image/png', sendNow: true },
  ])('queues $name with sendNow $sendNow', async ({ name, type, sendNow }) => {
    const textbox = renderComposer('look', true);
    fireEvent.paste(textbox, { clipboardData: { files: [new File(['x'], name, { type })] } });
    await screen.findByRole('button', { name: `Remove ${name}` });
    await act(async () => {});
    fireEvent.keyDown(textbox, { key: 'Enter' });

    await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1));
    expect(queueMessage.mock.calls[0][3]).toBe(sendNow);
  });

  it('keeps Stop until a video without text is uploaded, then sends it', async () => {
    let finishUpload = () => {};
    putBlob.mockReturnValue(new Promise<void>((resolve) => (finishUpload = resolve)));
    const textbox = renderComposer('', true);
    const video = new File(['x'], 'clip.mp4', { type: 'video/mp4' });
    fireEvent.paste(textbox, { clipboardData: { files: [video] } });
    await waitFor(() => expect(putBlob).toHaveBeenCalledTimes(1));
    const stop = screen.getByRole<HTMLButtonElement>('button', { name: 'Stop generating' });
    expect(stop.disabled).toBe(false);

    await act(async () => finishUpload());
    const send = screen.getByRole<HTMLButtonElement>('button', { name: 'Send message' });
    expect(send.disabled).toBe(false);
    fireEvent.click(send);

    await waitFor(() => expect(queueMessage).toHaveBeenCalledTimes(1));
    expect(queueMessage.mock.calls[0].slice(1)).toEqual(['Video message', [video], false]);
  });
});
