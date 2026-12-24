import type { InfiniteData, QueryClient } from '@tanstack/react-query';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { isMobileViewport } from '@/hooks/useIsMobile';
import { chatMachineId } from '@/store/machineOrigin';
import { useStreamStore } from '@/store/streamStore';
import type { PaginatedMessages } from '@/types/api.types';
import type { Chat, Message } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { isMobileApp } from '@/utils/platform';
import { authStorage, savedChatsStorage } from '@/utils/storage';

const MAX_SAVED_CHATS = 5;
const MAX_CHARS_PER_CHAT = 60_000;

const canSave = (chatId: string): boolean =>
  isMobileApp() && chatMachineId(chatId) === LOCAL_MACHINE_ID && !authStorage.hasAccountChanged();

function newestThatFit(items: Message[]): Message[] {
  let chars = 0;
  const end = items.findIndex((message) => {
    chars += JSON.stringify(message).length;
    return chars > MAX_CHARS_PER_CHAT;
  });
  return end === -1 ? items : items.slice(0, end);
}

export function readSavedChat(
  chatId: string | undefined,
): InfiniteData<PaginatedMessages, string | undefined> | undefined {
  // Only the phone layout's title says that a copy is being updated
  if (!chatId || !canSave(chatId) || !isMobileViewport()) return undefined;
  // The pane keeps the rows it shows while a reply streams, so the copy's would stay
  if (useStreamStore.getState().getStreamByChat(chatId)) return undefined;
  const saved = savedChatsStorage.read().find(({ id }) => id === chatId);
  // No cursor: loading an older page would mark the copy as confirmed by the server
  return (
    saved && {
      pages: [{ items: saved.items, next_cursor: null, has_more: false }],
      pageParams: [undefined],
    }
  );
}

export function saveChatPage(
  queryClient: QueryClient,
  chatId: string,
  items: Message[],
  revisionAtRequest: number,
): void {
  if (!canSave(chatId) || savedChatsStorage.getRevision() !== revisionAtRequest) return;
  // A differently spelled id reads the same chat, but no removal would find its copy
  if (items.some((message) => message.chat_id !== chatId)) return;
  if (queryClient.getQueryData<Chat>(queryKeys.chat(chatId))?.archived_at) return;
  const kept = newestThatFit(items);
  const others = savedChatsStorage.read().filter(({ id }) => id !== chatId);
  savedChatsStorage.write(
    kept.length > 0
      ? [{ id: chatId, savedAt: Date.now(), items: kept }, ...others].slice(0, MAX_SAVED_CHATS)
      : others,
  );
}

export function dropSavedChats(isDropped: (chatId: string) => boolean): void {
  if (isMobileApp() && !authStorage.hasAccountChanged()) savedChatsStorage.drop(isDropped);
}
