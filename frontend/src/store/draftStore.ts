import { create } from 'zustand';
import { useUIStore, type ComposerSelection } from '@/store/uiStore';
import { discardVideoUpload } from '@/utils/videoUpload';

interface Draft {
  text: string;
  files: File[];
}

interface ReturnTicket {
  chatId: string;
}

interface DraftState {
  drafts: Record<string, Draft>;
  // Sends that may still fail; forgetting a chat drops its tickets, so a late failure
  // can't bring its draft back.
  returnTickets: ReadonlySet<ReturnTicket>;
  getDraft: (chatId: string) => Draft;
  updateDraft: (chatId: string, update: (draft: Draft) => Draft) => void;
  openReturn: (chatId: string) => ReturnTicket;
  // False when the chat was forgotten since the ticket was opened.
  closeReturn: (ticket: ReturnTicket) => boolean;
  cleanupChats: (isForgotten: (chatId: string) => boolean) => void;
}

const EMPTY_DRAFT: Draft = { text: '', files: [] };

// Unsent composer input per chat, in memory only.
export const useDraftStore = create<DraftState>((set, get) => ({
  drafts: {},
  returnTickets: new Set(),
  getDraft: (chatId) => get().drafts[chatId] ?? EMPTY_DRAFT,
  updateDraft: (chatId, update) => {
    const next = update(get().getDraft(chatId));
    set((state) => {
      const drafts = { ...state.drafts };
      if (next.text || next.files.length > 0) drafts[chatId] = next;
      else delete drafts[chatId];
      return { drafts };
    });
  },
  openReturn: (chatId) => {
    const ticket = { chatId };
    set((state) => ({ returnTickets: new Set(state.returnTickets).add(ticket) }));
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
      returnTickets: new Set(
        [...state.returnTickets].filter((ticket) => !isForgotten(ticket.chatId)),
      ),
    }));
  },
}));

export function returnDraft(
  chatId: string,
  { text, files, selections }: Draft & { selections: ComposerSelection[] },
): void {
  useDraftStore.getState().updateDraft(chatId, (current) => ({
    text: [text, current.text].filter(Boolean).join('\n\n'),
    files: [...files, ...current.files],
  }));
  selections.forEach((selection) => useUIStore.getState().addComposerSelection(chatId, selection));
}
