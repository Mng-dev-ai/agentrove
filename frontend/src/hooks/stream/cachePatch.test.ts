// @vitest-environment jsdom

import { describe, it, expect, beforeEach } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import type { PaginatedMessages } from '@/types/api.types';
import type { Chat, MessageAttachment } from '@/types/chat.types';
import { makeMessage, readMessagePages, seedMessagePages } from '@/test/fixtures';
import { insertMessagesInCache, insertStartedTurnInCache } from './cachePatch';

const page = (...ids: string[]) => ids.map((id) => makeMessage(id));

function cachedIds(queryClient: QueryClient, chatId = 'c1'): string[][] | undefined {
  return readMessagePages(queryClient, chatId)?.map((items) => items.map((m) => m.id));
}

let queryClient: QueryClient;

beforeEach(() => {
  queryClient = new QueryClient();
});

describe('insertMessagesInCache', () => {
  it('prepends a new turn to the newest page in newest-first order', () => {
    seedMessagePages(queryClient, 'c1', [page('a1', 'u1'), page('a0', 'u0')]);

    insertMessagesInCache(queryClient, 'c1', [
      makeMessage('u2', { role: 'user' }),
      makeMessage('a2'),
    ]);

    expect(cachedIds(queryClient)).toEqual([
      ['a2', 'u2', 'a1', 'u1'],
      ['a0', 'u0'],
    ]);
  });

  it('slots a missing user message ahead of its already-cached assistant reply', () => {
    seedMessagePages(queryClient, 'c1', [page('a2', 'a1', 'u1')]);

    insertMessagesInCache(queryClient, 'c1', [
      makeMessage('u2', { role: 'user' }),
      makeMessage('a2'),
    ]);

    expect(cachedIds(queryClient)).toEqual([['a2', 'u2', 'a1', 'u1']]);
  });

  it('skips messages already present on older pages', () => {
    seedMessagePages(queryClient, 'c1', [page('a1'), page('u1')]);

    insertMessagesInCache(queryClient, 'c1', [
      makeMessage('u1', { role: 'user' }),
      makeMessage('a2'),
    ]);

    expect(cachedIds(queryClient)).toEqual([['a2', 'a1'], ['u1']]);
  });

  it('re-applies the insert once an in-flight fetch lands with stale data', async () => {
    let resolveFetch: (data: PaginatedMessages) => void = () => {};
    const fetching = queryClient.fetchInfiniteQuery({
      queryKey: queryKeys.messages('c1'),
      queryFn: () => new Promise<PaginatedMessages>((resolve) => (resolveFetch = resolve)),
      initialPageParam: null,
    });

    insertMessagesInCache(queryClient, 'c1', [
      makeMessage('u1', { role: 'user' }),
      makeMessage('a1'),
    ]);
    resolveFetch({ items: page('a0'), next_cursor: null, has_more: false });
    await fetching;
    await Promise.resolve();

    expect(cachedIds(queryClient)).toEqual([['a1', 'u1', 'a0']]);
  });
});

describe('insertStartedTurnInCache', () => {
  const chat = {
    id: 'c1',
    last_model_id: 'old-model',
    last_thinking_mode: 'low',
    last_persona_name: null,
  } as Chat;

  it('stamps the turn settings on the chat and inserts the user/assistant pair', () => {
    queryClient.setQueryData(queryKeys.chat('c1'), chat);
    seedMessagePages(queryClient, 'c1', [page('a0')]);

    insertStartedTurnInCache(queryClient, {
      kind: 'stream_started',
      chat_id: 'c1',
      message_id: 'a1',
      user_message_id: 'u1',
      content: 'hello',
      attachments: null,
      model_id: 'new-model',
      permission_mode: 'plan',
      checkpoint_id: 'cp1',
    });

    expect(queryClient.getQueryData<Chat>(queryKeys.chat('c1'))).toMatchObject({
      last_model_id: 'new-model',
      last_permission_mode: 'plan',
      last_thinking_mode: 'low',
    });
    const [assistant, user] = readMessagePages(queryClient, 'c1')![0];
    expect(user).toMatchObject({ id: 'u1', role: 'user', content_text: 'hello', attachments: [] });
    expect(assistant).toMatchObject({
      id: 'a1',
      stream_status: 'in_progress',
      model_id: 'new-model',
      checkpoint_id: 'cp1',
    });
  });

  it('puts a video from video_attachments into the user message', () => {
    const video: MessageAttachment = {
      id: 'v1',
      message_id: 'u1',
      file_url: '/v',
      file_type: 'video',
      created_at: '2026-01-01T00:00:00Z',
    };
    seedMessagePages(queryClient, 'c1', [page('a0')]);
    insertStartedTurnInCache(queryClient, {
      kind: 'stream_started',
      chat_id: 'c1',
      message_id: 'a1',
      user_message_id: 'u1',
      content: 'watch',
      attachments: [],
      video_attachments: [video],
      model_id: 'model',
      checkpoint_id: null,
    });
    expect(readMessagePages(queryClient, 'c1')![0][1].attachments).toEqual([video]);
  });

  const turnStarted = (turn: number) => ({
    kind: 'stream_started' as const,
    chat_id: 'p',
    message_id: `a${turn}`,
    user_message_id: `u${turn}`,
    content: `Automated update ${turn}`,
    app_notice: true,
    attachments: null,
    model_id: 'model',
    checkpoint_id: null,
  });

  it.each([
    ['an orphan prune invalidated it between the turns', true],
    ['no prune ran between the turns', false],
  ])('leaves an unobserved chat due for refetch when %s', (_, pruned) => {
    seedMessagePages(queryClient, 'p', [[makeMessage('a0', { stream_status: 'completed' })]]);
    const query = queryClient.getQueryCache().find({ queryKey: queryKeys.messages('p') })!;

    insertStartedTurnInCache(queryClient, turnStarted(1));
    if (pruned) void queryClient.invalidateQueries({ queryKey: queryKeys.messages('p') });
    insertStartedTurnInCache(queryClient, turnStarted(2));

    expect(query.state.isInvalidated).toBe(true);
    expect(cachedIds(queryClient, 'p')).toEqual([['a2', 'u2', 'a1', 'u1', 'a0']]);
  });
});
