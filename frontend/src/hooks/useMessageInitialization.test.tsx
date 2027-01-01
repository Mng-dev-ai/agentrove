// @vitest-environment jsdom

import { useState } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useMessageInitialization } from './useMessageInitialization';
import { chatStorage } from '@/utils/storage';
import type { Message, MessageAttachment } from '@/types/chat.types';
import { makeMessage } from '@/test/fixtures';

type Params = Parameters<typeof useMessageInitialization>[0];
type Props = Omit<Params, 'setMessages' | 'setMessagesConfirmed' | 'setInitialPrompt'>;

const defaults: Props = {
  fetchedMessages: [],
  messagesUnconfirmed: false,
  chatId: 'c1',
  selectedModelId: 'model-1',
  initialPromptFromRoute: null,
  initialPromptSent: false,
  wasAborted: false,
  attachedFiles: [],
  isLoading: false,
  isStreaming: false,
};

function renderInit(overrides: Partial<Props> = {}, seed: Message[] = []) {
  const setInitialPrompt = vi.fn();
  const setMessagesConfirmed = vi.fn();
  const hook = renderHook(
    (props: Props) => {
      const [messages, setMessages] = useState<Message[]>(seed);
      useMessageInitialization({
        ...props,
        setMessages,
        setMessagesConfirmed,
        setInitialPrompt,
      });
      return { messages, setMessages };
    },
    { initialProps: { ...defaults, ...overrides } },
  );
  return { ...hook, setInitialPrompt };
}

beforeEach(() => {
  chatStorage.removeEventId('c1');
});

describe('useMessageInitialization', () => {
  it('normalizes fetched messages into local state, deriving is_bot from role', () => {
    const { result } = renderInit({ fetchedMessages: [makeMessage('m1', { is_bot: false })] });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({ id: 'm1', is_bot: true });
  });

  it('keeps the server file type of an attachment without a known extension', () => {
    const attachment: MessageAttachment = {
      id: 'a1',
      message_id: 'm1',
      file_url: '/api/v1/attachments/a1/preview',
      file_type: 'audio',
      filename: 'voice',
      created_at: '2026-01-01T00:00:00Z',
    };
    const { result } = renderInit({
      fetchedMessages: [makeMessage('m1', { attachments: [attachment] })],
    });

    expect(result.current.messages[0].attachments).toEqual([attachment]);
  });

  it('renders a message whose attachment has a future file type', () => {
    const attachment = { id: 'a1', file_url: '/a', file_type: 'hologram', filename: 'clip' };
    const { result } = renderInit({
      fetchedMessages: [
        makeMessage('m1', { attachments: [attachment as unknown as MessageAttachment] }),
      ],
    });

    expect(result.current.messages[0].attachments).toEqual([attachment]);
  });

  it('keeps a locally ended turn marked when it is read back from cache until a page clears it', () => {
    const stopped = makeMessage('a1', { stream_status: 'interrupted', tool_results_omitted: true });
    const { result, rerender } = renderInit({
      fetchedMessages: [{ ...stopped, unconfirmed_terminal: true }],
    });
    expect(result.current.messages[0].unconfirmed_terminal).toBe(true);

    rerender({ ...defaults, fetchedMessages: [stopped] });
    expect(result.current.messages[0].unconfirmed_terminal).toBeUndefined();
  });

  it.each([{ wasAborted: true }, { isStreaming: true }])(
    'settles only the locally ended turn from a finished page while %o',
    (state) => {
      const local = [
        makeMessage('a1', { content_text: 'local', stream_status: 'interrupted' }),
        makeMessage('a2', { content_text: 'local', stream_status: 'interrupted' }),
        makeMessage('a3', { content_text: 'local' }),
      ];
      local[1].unconfirmed_terminal = true;
      const { result, rerender } = renderInit(
        { ...state, fetchedMessages: [makeMessage('a2')] },
        local,
      );
      expect(result.current.messages.find(({ id }) => id === 'a2')).toBe(local[1]);

      const server = { content_text: 'server', stream_status: 'interrupted' } as const;
      rerender({
        ...defaults,
        ...state,
        fetchedMessages: [makeMessage('a1', server), makeMessage('a2', server), makeMessage('a3')],
      });
      expect(result.current.messages.map((message) => message.content_text)).toEqual([
        'local',
        'server',
        'local',
      ]);
      expect(result.current.messages[1].unconfirmed_terminal).toBeUndefined();
    },
  );

  it('persists the highest last_seq for stream-reconnect resumption', () => {
    renderInit({
      fetchedMessages: [makeMessage('a', { last_seq: 3 }), makeMessage('b', { last_seq: 8 })],
    });
    expect(chatStorage.getEventId('c1')).toBe('8');
  });

  it('while loading, only inserts missing fetched messages and keeps live ones', () => {
    const live = makeMessage('m1', { content_text: 'live content' });
    const { result } = renderInit(
      { fetchedMessages: [makeMessage('m1'), makeMessage('m2')], isLoading: true },
      [live],
    );

    expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(result.current.messages[0]).toBe(live);
    expect(chatStorage.getEventId('c1')).toBeNull();
  });

  it('does not re-seed after an abort', () => {
    const local = [makeMessage('m1')];
    const { result } = renderInit(
      { fetchedMessages: [makeMessage('m1'), makeMessage('m2')], wasAborted: true },
      local,
    );
    expect(result.current.messages).toBe(local);
  });

  it('after an abort, adds only a missing attachment to an earlier reply', () => {
    const stopped = makeMessage('a2', { content_text: 'local partial' });
    const local = [makeMessage('a1', { content_text: 'local reply' }), stopped];
    const attached = makeMessage('a1', {
      attachments: [
        {
          id: 'att1',
          message_id: 'a1',
          file_url: '/api/v1/attachments/att1/preview',
          file_type: 'pdf',
          filename: 'report.pdf',
          created_at: '2024-01-01T00:00:00Z',
        },
      ],
    });
    const props = {
      fetchedMessages: [attached, makeMessage('a2'), makeMessage('a3')],
      wasAborted: true,
    };

    const { result, rerender } = renderInit(props, local);

    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[0]).toMatchObject({
      content_text: 'local reply',
      attachments: [{ id: 'att1' }],
    });
    expect(result.current.messages[1]).toBe(stopped);

    const finished = makeMessage('a2', { stream_status: 'completed', last_seq: 9 });
    rerender({ ...defaults, ...props, fetchedMessages: [attached, finished] });
    expect(result.current.messages[1]).toBe(stopped);
  });

  it('injects a synthetic user message for the initial-prompt flow, once', () => {
    const { result, rerender, setInitialPrompt } = renderInit({
      initialPromptFromRoute: 'draft an email',
    });

    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({
      role: 'user',
      content_text: 'draft an email',
    });
    expect(setInitialPrompt).toHaveBeenCalledWith('draft an email');

    const injected = result.current.messages[0];
    rerender({ ...defaults, initialPromptFromRoute: 'draft an email', fetchedMessages: [] });
    expect(result.current.messages).toEqual([injected]);
    expect(setInitialPrompt).toHaveBeenCalledTimes(1);
  });

  it('skips the initial-prompt injection until a model is selected', () => {
    const { result, setInitialPrompt } = renderInit({
      initialPromptFromRoute: 'draft an email',
      selectedModelId: null,
    });
    expect(result.current.messages).toEqual([]);
    expect(setInitialPrompt).not.toHaveBeenCalled();
  });

  it('does not re-inject once the initial prompt was already sent', () => {
    const { result } = renderInit({
      initialPromptFromRoute: 'draft an email',
      initialPromptSent: true,
    });
    expect(result.current.messages).toEqual([]);
  });

  it('while streaming, merges new fetched messages without clobbering live state', () => {
    const { result, rerender } = renderInit({ fetchedMessages: [makeMessage('m1')] });
    const live = makeMessage('m1', { content_text: 'live content' });
    act(() => result.current.setMessages([live]));

    const streamingProps = {
      ...defaults,
      fetchedMessages: [makeMessage('m1'), makeMessage('m2')],
      isStreaming: true,
    };
    rerender(streamingProps);
    expect(result.current.messages.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(result.current.messages[0]).toBe(live);

    act(() => result.current.setMessages([live]));
    rerender({ ...streamingProps, fetchedMessages: [...streamingProps.fetchedMessages] });
    expect(result.current.messages).toEqual([live]);
  });

  it('adds a fetched attachment to a local reply on the first pass of a running stream', () => {
    const attached = makeMessage('a1', {
      attachments: [
        {
          id: 'att1',
          message_id: 'a1',
          file_url: '/api/v1/attachments/att1/preview',
          file_type: 'audio',
          filename: 'voice.mp3',
          created_at: '2024-01-01T00:00:00Z',
        },
      ],
    });

    const { result } = renderInit({ fetchedMessages: [attached], isStreaming: true }, [
      makeMessage('a1', { content_text: 'live content' }),
    ]);

    expect(result.current.messages).toMatchObject([
      { id: 'a1', content_text: 'live content', attachments: [{ id: 'att1' }] },
    ]);
  });

  it('while streaming, settles an earlier turn the fetch reports finished', () => {
    const user1 = makeMessage('u1', { role: 'user', stream_status: 'completed' });
    const user2 = makeMessage('u2', { role: 'user', stream_status: 'completed' });
    const live = makeMessage('a2', { content_text: 'live content' });
    const local = [user1, makeMessage('a1'), user2, live];
    const { result, rerender } = renderInit(
      { fetchedMessages: [user1, makeMessage('a1'), user2, makeMessage('a2')], isStreaming: true },
      local,
    );

    const finished = makeMessage('a1', {
      content_text: 'turn 1 reply',
      stream_status: 'completed',
    });
    rerender({
      ...defaults,
      fetchedMessages: [user1, finished, user2, makeMessage('a2')],
      isStreaming: true,
    });

    expect(result.current.messages[1]).toMatchObject({
      id: 'a1',
      content_text: 'turn 1 reply',
      stream_status: 'completed',
    });
    expect(result.current.messages[3]).toBe(live);
  });

  it('while streaming, adds an attachment that lands on an earlier reply', () => {
    const user2 = makeMessage('u2', { role: 'user', stream_status: 'completed' });
    const live = makeMessage('a2', { content_text: 'live content' });
    const fetched = [makeMessage('a1'), user2, makeMessage('a2')];
    const { result, rerender } = renderInit({ fetchedMessages: fetched, isStreaming: true });
    act(() =>
      result.current.setMessages([makeMessage('a1', { content_text: 'local reply' }), user2, live]),
    );
    rerender({ ...defaults, fetchedMessages: [...fetched], isStreaming: true });

    const attached = makeMessage('a1', {
      attachments: [
        {
          id: 'att1',
          message_id: 'a1',
          file_url: '/api/v1/attachments/att1/preview',
          file_type: 'pdf',
          filename: 'report.pdf',
          created_at: '2024-01-01T00:00:00Z',
        },
      ],
    });
    rerender({
      ...defaults,
      fetchedMessages: [attached, ...fetched.slice(1)],
      isStreaming: true,
    });

    expect(result.current.messages[0]).toMatchObject({
      content_text: 'local reply',
      attachments: [{ id: 'att1' }],
    });
    expect(result.current.messages[2]).toBe(live);
  });
});
