import toast from 'react-hot-toast';
import { queryClient } from '@/lib/queryClient';
import { applyCreatedChat } from '@/hooks/queries/chatListCache';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { discardUnusedChat } from '@/hooks/queries/useChatQueries';
import { hasUnsentInput } from '@/hooks/useInputState';
import { chatService } from '@/services/chatService';
import { ServiceError } from '@/services/base/ServiceError';
import type { PermissionMode } from '@/store/chatSettingsStore';
import { beginTurnStart, endTurnStart, turnStartsByChat } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import { startChatTurn } from '@/utils/chatTurn';
import { agentTileFor, tileChatId } from '@/utils/tileHelpers';
import { AGENT_LABELS, type Chat, type Model } from '@/types/chat.types';
import type { SlashCommand, TileId } from '@/types/ui.types';

const SIDE_QUESTION_COMMAND = /^\s*\/btw(?:\s+([\s\S]*))?$/;
const SIDE_QUESTION_SLASH_COMMAND: SlashCommand = {
  value: '/btw',
  label: 'Btw',
  description: 'Ask a side question without interrupting this turn',
};
const NO_FINISHED_REPLY = 'Side questions need at least one finished reply in this chat.';
const SIDE_CHAT_TITLE = 'Side chat';
const pendingSideChatParents = new Set<string>();

export type SideQuestionIntent =
  | { kind: 'ask'; chat: Chat; model: Model; question: string }
  | { kind: 'refuse'; message: string }
  | { kind: 'empty' };

interface SideQuestionSettings {
  permissionMode: PermissionMode;
  thinkingMode: string;
  personaName: string;
}

interface SideQuestionInput {
  prompt: string;
  attachedFiles: File[] | null;
}

// The fork copies the agent's own session, so the chat must have run on that agent.
export function canForkChat(chat: Chat, chatModel: Model | undefined): boolean {
  return (
    !chat.channel_id &&
    !!chatModel?.supports_fork &&
    chat.session_agent_kind === chatModel.agent_kind
  );
}

export function canAskSideQuestion(chat: Chat | undefined, chatModel: Model | undefined): boolean {
  return !!chat && !chat.parent_chat_id && canForkChat(chat, chatModel);
}

export function withSideQuestionCommand(commands: SlashCommand[] | undefined): SlashCommand[] {
  return [
    SIDE_QUESTION_SLASH_COMMAND,
    ...(commands ?? []).filter((command) => command.value !== SIDE_QUESTION_SLASH_COMMAND.value),
  ];
}

export function sideQuestionUnavailableReason(
  chat: Chat | undefined,
  chatModel: Model | undefined,
): string | null {
  if (chat?.parent_chat_id) return "Side questions aren't available inside a sub-thread.";
  if (chatModel && !chatModel.supports_fork) {
    return `Side questions aren't available for ${AGENT_LABELS[chatModel.agent_kind]} yet.`;
  }
  return canAskSideQuestion(chat, chatModel) ? null : NO_FINISHED_REPLY;
}

export function sideQuestionIntent(
  text: string,
  chat: Chat | undefined,
  chatModel: Model | undefined,
): SideQuestionIntent | null {
  const match = SIDE_QUESTION_COMMAND.exec(text);
  if (!match) return null;
  const question = match[1]?.trim() ?? '';
  if (!question) return { kind: 'empty' };
  const reason = sideQuestionUnavailableReason(chat, chatModel);
  if (reason || !chat || !chatModel) {
    return { kind: 'refuse', message: reason ?? NO_FINISHED_REPLY };
  }
  return { kind: 'ask', chat, model: chatModel, question };
}

export function sideQuestionErrorMessage(error: unknown): string {
  if (error instanceof ServiceError && error.status === 409) return NO_FINISHED_REPLY;
  return error instanceof Error ? error.message : 'Failed to ask the side question';
}

function sideChatTitle(text: string): string {
  return text.trim().replace(/\s+/g, ' ').slice(0, 80);
}

function isSideChat(chat: Chat | undefined): chat is Chat {
  return !!chat?.parent_chat_id && !!chat.forked_from_chat_id;
}

// Only what the server can't see; the discard route decides whether the chat is unused.
function mayBeUnusedSideChat(chatId: string): boolean {
  return (
    isSideChat(queryClient.getQueryData<Chat>(queryKeys.chat(chatId))) &&
    !turnStartsByChat.has(chatId) &&
    !useUIStore.getState().composerSelectionsByChat[chatId]?.length &&
    !hasUnsentInput(chatId)
  );
}

// Decides before the pane unmounts: its composer attachments live only while it is mounted.
function discardUnusedSideChatsClosedBy(closePanes: () => void): void {
  const candidates = useUIStore.getState().splitChatIds.filter(mayBeUnusedSideChat);
  closePanes();
  const open = useUIStore.getState().splitChatIds;
  for (const chatId of candidates) {
    if (!open.includes(chatId)) void discardUnusedChat(queryClient, chatId).catch(() => undefined);
  }
}

export function closeSplitChatPane(chatId: string): void {
  discardUnusedSideChatsClosedBy(() => useUIStore.getState().closeSplitChat(chatId));
}

function openForkedSideChat(sideChatId: string, askingChatId: string): void {
  discardUnusedSideChatsClosedBy(() =>
    useUIStore.getState().openSideQuestion(sideChatId, askingChatId),
  );
}

// The route chat of a mounted chat page, or a chat in one of its split panes.
export function isChatOnScreen(chatId: string): boolean {
  const { mountedSurfaceId, splitChatIds } = useUIStore.getState();
  return (
    mountedSurfaceId !== null && (mountedSurfaceId === chatId || splitChatIds.includes(chatId))
  );
}

function openSplitSideChatId(chat: Chat): string | undefined {
  return useUIStore.getState().splitChatIds.find((id) => {
    const splitChat = queryClient.getQueryData<Chat>(queryKeys.chat(id));
    return splitChat?.parent_chat_id === chat.id && splitChat.forked_from_chat_id === chat.id;
  });
}

function visibleAgentTileOf(chatId: string): TileId | undefined {
  const { visibleLayout, splitChatIds } = useUIStore.getState();
  return visibleLayout
    .flat()
    .find(
      (tileId) =>
        tileId === agentTileFor(tileId) && tileChatId(tileId, splitChatIds, undefined) === chatId,
    );
}

export async function openSideChat(chat: Chat): Promise<void> {
  if (pendingSideChatParents.has(chat.id)) return;
  pendingSideChatParents.add(chat.id);
  try {
    let sideChatId = openSplitSideChatId(chat);
    if (!sideChatId) {
      const sideChat = await chatService.forkChat(chat.id, {
        asSubThread: true,
        title: SIDE_CHAT_TITLE,
      });
      await applyCreatedChat(queryClient, sideChat);
      sideChatId = sideChat.id;
      if (!isChatOnScreen(chat.id)) return;
      openForkedSideChat(sideChatId, chat.id);
    }
    // Focus without rebuilding the grid, which would drop tiles shown beside the parent.
    const tile = visibleAgentTileOf(sideChatId);
    if (tile) useUIStore.getState().focusTile(tile);
    else useUIStore.getState().openSideQuestion(sideChatId, chat.id);
  } catch (error) {
    toast.error(sideQuestionErrorMessage(error));
  } finally {
    pendingSideChatParents.delete(chat.id);
  }
}

export async function startSideQuestion(
  { chat, model, question }: Extract<SideQuestionIntent, { kind: 'ask' }>,
  { prompt, attachedFiles }: SideQuestionInput,
  fallback: SideQuestionSettings,
): Promise<void> {
  const sideChat = await chatService.forkChat(chat.id, {
    asSubThread: true,
    title: sideChatTitle(question),
  });
  // Marked before the fork reaches any cache, where its pane could be opened and closed.
  beginTurnStart(sideChat.id);
  try {
    await applyCreatedChat(queryClient, sideChat);
    openForkedSideChat(sideChat.id, chat.id);
    await startChatTurn({
      prompt,
      chat_id: sideChat.id,
      model_id: sideChat.last_model_id ?? model.model_id,
      attached_files: attachedFiles ?? undefined,
      permission_mode: sideChat.last_permission_mode ?? fallback.permissionMode,
      thinking_mode: sideChat.last_thinking_mode ?? fallback.thinkingMode,
      selected_persona_name: sideChat.last_persona_name ?? fallback.personaName,
    });
  } finally {
    endTurnStart(sideChat.id);
  }
}
