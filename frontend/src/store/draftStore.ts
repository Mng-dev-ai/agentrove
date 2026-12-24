import { create } from 'zustand';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { unsentMessagesStorage } from '@/utils/storage';
import { discardVideoUpload } from '@/utils/videoUpload';

export interface Draft {
  text: string;
  files: File[];
}

interface Resend {
  id: string;
  prompt: string;
  files: File[];
  selections: ComposerSelection[] | undefined;
}

interface ReturnTicket {
  chatId: string;
}

interface DraftState {
  drafts: Record<string, Draft>;
  // The message id of a failed send, for as long as its returned draft is untouched.
  resends: Record<string, Resend>;
  // Sends that may still fail; forgetting a chat drops its tickets, so a late failure
  // can't bring its draft back.
  returnTickets: ReadonlySet<ReturnTicket>;
  getDraft: (chatId: string) => Draft;
  updateDraft: (chatId: string, update: (draft: Draft) => Draft) => void;
  openReturn: (chatId: string) => ReturnTicket;
  // False when the chat was forgotten since the ticket was opened.
  closeReturn: (ticket: ReturnTicket) => boolean;
  // The returned draft's message id, if this is still the same message.
  sendIdFor: (chatId: string, prompt: string, files: File[]) => string | undefined;
  cleanupChats: (isForgotten: (chatId: string) => boolean) => void;
}

const EMPTY_DRAFT: Draft = { text: '', files: [] };

const sameFiles = (a: File[], b: File[]): boolean =>
  a.length === b.length && a.every((file, index) => file === b[index]);

function withoutChat<T>(byChat: Record<string, T>, chatId: string): Record<string, T> {
  const rest = { ...byChat };
  delete rest[chatId];
  return rest;
}

// Unsent composer input per chat, in memory only.
export const useDraftStore = create<DraftState>((set, get) => ({
  drafts: {},
  resends: {},
  returnTickets: new Set(),
  getDraft: (chatId) => get().drafts[chatId] ?? EMPTY_DRAFT,
  updateDraft: (chatId, update) => {
    const current = get().getDraft(chatId);
    const next = update(current);
    const isEdited = next.text !== current.text || !sameFiles(next.files, current.files);
    set((state) => {
      const drafts = withoutChat(state.drafts, chatId);
      if (next.text || next.files.length > 0) drafts[chatId] = next;
      return {
        drafts,
        resends: isEdited ? withoutChat(state.resends, chatId) : state.resends,
      };
    });
  },
  sendIdFor: (chatId, prompt, files) => {
    const resend = get().resends[chatId];
    return resend &&
      resend.prompt === prompt.trim() &&
      sameFiles(resend.files, files) &&
      resend.selections === useUIStore.getState().composerSelectionsByChat[chatId]
      ? resend.id
      : undefined;
  },
  openReturn: (chatId) => {
    const ticket = { chatId };
    set((state) => ({
      returnTickets: new Set(state.returnTickets).add(ticket),
      resends: withoutChat(state.resends, chatId),
    }));
    return ticket;
  },
  closeReturn: (ticket) => {
    if (!get().returnTickets.has(ticket)) return false;
    set((state) => ({
      returnTickets: new Set([...state.returnTickets].filter((open) => open !== ticket)),
    }));
    return true;
  },
  cleanupChats: (isForgotten) => {
    const entries = Object.entries(get().drafts);
    const forgotten = entries.filter(([chatId]) => isForgotten(chatId));
    forgotten.forEach(([, draft]) => draft.files.forEach(discardVideoUpload));
    set((state) => ({
      drafts: Object.fromEntries(entries.filter(([chatId]) => !isForgotten(chatId))),
      resends: Object.fromEntries(
        Object.entries(state.resends).filter(([chatId]) => !isForgotten(chatId)),
      ),
      returnTickets: new Set(
        [...state.returnTickets].filter((ticket) => !isForgotten(ticket.chatId)),
      ),
    }));
  },
}));

// Messages an app kill kept from being sent wait in their composers, and are never sent from here.
export function restoreUnsentMessages(): void {
  const { updateDraft } = useDraftStore.getState();
  for (const [chatId, text] of unsentMessagesStorage.take()) {
    updateDraft(chatId, (draft) => ({ ...draft, text: draft.text || text }));
  }
}

export function returnDraft(
  chatId: string,
  { text, files, selections }: Draft & { selections: ComposerSelection[] },
  resend?: { id: string; prompt: string },
): void {
  useDraftStore.getState().updateDraft(chatId, (current) => ({
    text: [text, current.text].filter(Boolean).join('\n\n'),
    files: [...files, ...current.files],
  }));
  selections.forEach((selection) => useUIStore.getState().addComposerSelection(chatId, selection));
  if (resend) {
    useDraftStore.setState((state) => ({
      resends: {
        ...state.resends,
        [chatId]: {
          id: resend.id,
          prompt: resend.prompt.trim(),
          files,
          selections: useUIStore.getState().composerSelectionsByChat[chatId],
        },
      },
    }));
  }
}
