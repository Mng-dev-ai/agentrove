// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { queryClient } from '@/lib/queryClient';
import { ServiceError } from '@/services/base/ServiceError';
import { chatService } from '@/services/chatService';
import { DEFAULT_PERMISSION_MODE } from '@/store/chatSettingsStore';
import { returnDraft, useDraftStore } from '@/store/draftStore';
import { beginTurnStart, endTurnStart, turnStartsByChat } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import type { Chat, Model } from '@/types/chat.types';
import {
  canAskSideQuestion,
  closeSplitChatPane,
  openSideChat,
  sideQuestionIntent,
  sideQuestionUnavailableReason,
  startSideQuestion,
  withSideQuestionCommand,
} from './sideQuestion';

const sonnet: Model = {
  model_id: 'sonnet',
  name: 'Sonnet',
  agent_kind: 'claude',
  context_window: null,
  thinking_modes: [],
  supports_fork: true,
};
const copilot: Model = {
  model_id: 'copilot:gpt',
  name: 'GPT',
  agent_kind: 'copilot',
  context_window: null,
  thinking_modes: [],
};
const models = new Map([sonnet, copilot].map((model) => [model.model_id, model]));

const claudeChat = {
  id: 'chat-1',
  parent_chat_id: null,
  channel_id: null,
  session_agent_kind: 'claude',
  last_model_id: 'sonnet',
} as Chat;
const sideChat = {
  ...claudeChat,
  id: 'side-1',
  title: 'Side chat',
  parent_chat_id: claudeChat.id,
  forked_from_chat_id: claudeChat.id,
} as Chat;
const copilotChat = {
  ...claudeChat,
  session_agent_kind: 'copilot',
  last_model_id: 'copilot:gpt',
} as Chat;

function intentFor(text: string, chat: Chat | undefined) {
  return sideQuestionIntent(text, chat, models.get(chat?.last_model_id ?? ''));
}

describe('sideQuestionIntent', () => {
  it.each([
    ['/btw where is the retry logic?', 'where is the retry logic?'],
    ['  /btw where is the retry logic?', 'where is the retry logic?'],
  ])('asks the question in %j', (text, question) => {
    expect(intentFor(text, claudeChat)).toEqual({
      kind: 'ask',
      chat: claudeChat,
      model: sonnet,
      question,
    });
  });

  it.each(['/btw', '/btw   '])('holds back %j without a question', (text) => {
    expect(intentFor(text, claudeChat)).toEqual({ kind: 'empty' });
  });

  it.each(['/btwx why', 'why /btw', 'plain message'])('leaves %j to the agent', (text) => {
    expect(intentFor(text, claudeChat)).toBeNull();
  });

  it("follows the chat's last model, not a non-fork model picked in the composer", () => {
    expect(intentFor('/btw why', claudeChat)).toMatchObject({ kind: 'ask', model: sonnet });
  });

  it("refuses a chat whose last model can't fork, whatever the composer picked", () => {
    expect(intentFor('/btw why', copilotChat)).toEqual({
      kind: 'refuse',
      message: "Side questions aren't available for Copilot yet.",
    });
  });

  it('refuses inside a sub-thread', () => {
    expect(intentFor('/btw why', { ...claudeChat, parent_chat_id: 'parent-1' })).toEqual({
      kind: 'refuse',
      message: "Side questions aren't available inside a sub-thread.",
    });
  });
});

describe('canAskSideQuestion', () => {
  it.each([
    ['a top-level chat that last ran on a fork-capable model', claudeChat, true],
    ['the landing composer, which has no chat', undefined, false],
    ['a sub-thread', { ...claudeChat, parent_chat_id: 'parent-1' }, false],
    ["a chat whose last model can't fork", copilotChat, false],
    ['a chat with no finished turn', { ...claudeChat, session_agent_kind: null }, false],
  ])('offers /btw in %s: %s', (_label, chat, offered) => {
    expect(canAskSideQuestion(chat, models.get(chat?.last_model_id ?? ''))).toBe(offered);
  });
});

describe('sideQuestionUnavailableReason', () => {
  it.each([
    [
      'a sub-thread',
      { ...claudeChat, parent_chat_id: 'parent-1' },
      sonnet,
      "Side questions aren't available inside a sub-thread.",
    ],
    [
      "a chat whose model can't fork",
      copilotChat,
      copilot,
      "Side questions aren't available for Copilot yet.",
    ],
    [
      'a chat with no finished reply',
      { ...claudeChat, session_agent_kind: null },
      sonnet,
      'Side questions need at least one finished reply in this chat.',
    ],
    ['an available chat', claudeChat, sonnet, null],
  ])('explains %s', (_label, chat, model, reason) => {
    expect(sideQuestionUnavailableReason(chat, model)).toBe(reason);
  });
});

describe('openSideChat', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it('focuses the open side chat of the same parent instead of forking again', async () => {
    const forkChat = vi.spyOn(chatService, 'forkChat');
    queryClient.setQueryData(queryKeys.chat(sideChat.id), sideChat);
    useUIStore.setState({
      splitChatIds: [sideChat.id],
      activeAgentTile: 'agent:primary',
      focusedTile: 'agent:primary',
    });

    await openSideChat(claudeChat);

    expect(forkChat).not.toHaveBeenCalled();
    expect(useUIStore.getState().activeAgentTile).toBe('agent:split-1');
  });
});

describe('closeSplitChatPane', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
    turnStartsByChat.clear();
    useDraftStore.setState({ drafts: {}, resends: {} });
    useUIStore.setState({ composerSelectionsByChat: {} });
  });

  function showSideChatPane() {
    queryClient.setQueryData(queryKeys.chat(sideChat.id), sideChat);
    useUIStore.setState({ splitChatIds: [sideChat.id] });
  }

  it('does not ask to discard a side chat whose first turn is starting', () => {
    const discard = vi.spyOn(chatService, 'discardUnusedChat').mockResolvedValue();
    showSideChatPane();
    beginTurnStart(sideChat.id);

    closeSplitChatPane(sideChat.id);

    expect(discard).not.toHaveBeenCalled();
  });

  it('keeps a side chat starting while another start on it is still in flight', () => {
    const discard = vi.spyOn(chatService, 'discardUnusedChat').mockResolvedValue();
    showSideChatPane();
    beginTurnStart(sideChat.id);
    beginTurnStart(sideChat.id);
    endTurnStart(sideChat.id);

    closeSplitChatPane(sideChat.id);

    expect(turnStartsByChat.has(sideChat.id)).toBe(true);
    expect(discard).not.toHaveBeenCalled();
  });

  it.each([
    ['file', { text: '', files: [new File([], 'photo.png')], selections: [] }],
    ['chip', { text: '', files: [], selections: [{ kind: 'chat' as const, text: 'quoted' }] }],
  ])('does not ask to discard a side chat that holds only a %s', (_label, draft) => {
    const discard = vi.spyOn(chatService, 'discardUnusedChat').mockResolvedValue();
    showSideChatPane();
    returnDraft(sideChat.id, draft);

    closeSplitChatPane(sideChat.id);

    expect(discard).not.toHaveBeenCalled();
  });

  it('keeps the caches of a side chat the server refuses to discard', async () => {
    const discard = vi
      .spyOn(chatService, 'discardUnusedChat')
      .mockRejectedValue(new ServiceError('Not discardable', undefined, {}, 409));
    showSideChatPane();

    closeSplitChatPane(sideChat.id);
    await vi.waitFor(() => expect(discard).toHaveBeenCalledWith(sideChat.id));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(queryClient.getQueryData(queryKeys.chat(sideChat.id))).toEqual(sideChat);
  });
});

describe('startSideQuestion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    queryClient.clear();
    turnStartsByChat.clear();
  });

  it('marks the fork as starting a turn before the fork is cached', async () => {
    vi.spyOn(chatService, 'forkChat').mockResolvedValue(sideChat);
    vi.spyOn(chatService, 'startCompletion').mockResolvedValue({ messageId: 'm-1' });
    const setQueryData = queryClient.setQueryData.bind(queryClient);
    let markedWhenCached = false;
    vi.spyOn(queryClient, 'setQueryData').mockImplementation((key, updater) => {
      if (JSON.stringify(key) === JSON.stringify(queryKeys.chat(sideChat.id))) {
        markedWhenCached = turnStartsByChat.has(sideChat.id);
      }
      return setQueryData(key, updater);
    });

    await startSideQuestion(
      { kind: 'ask', chat: claudeChat, model: sonnet, question: 'why?' },
      { prompt: 'why?', attachedFiles: null },
      { permissionMode: DEFAULT_PERMISSION_MODE, thinkingMode: '', personaName: 'default' },
    );

    expect(markedWhenCached).toBe(true);
  });
});

describe('withSideQuestionCommand', () => {
  it('lists /btw once, first, even when the agent advertises it too', () => {
    const compact = { value: '/compact', label: 'compact', description: 'Compact' };
    const advertised = { value: '/btw', label: 'btw', description: 'Ask a quick side question' };

    const commands = withSideQuestionCommand([advertised, compact]);

    expect(commands.map((command) => command.value)).toEqual(['/btw', '/compact']);
    expect(commands[0].description).toBe('Ask a side question without interrupting this turn');
    expect(withSideQuestionCommand(undefined).map((command) => command.value)).toEqual(['/btw']);
  });
});
