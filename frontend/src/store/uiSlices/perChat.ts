import type { StateCreator } from 'zustand';
import type { LastThread } from '@/types/ui.types';
import type { UIStoreState } from '@/store/uiStore';

export interface EditorCodeSelection {
  path: string;
  startLine: number;
  endLine: number;
  languageId: string;
  text: string;
  // Diff-view review comment; serialized under the code block at send.
  comment?: string;
}

// Chat message selection — no file/line identity.
export interface ChatTextSelection {
  kind: 'chat';
  text: string;
}

export type ComposerSelection = EditorCodeSelection | ChatTextSelection;

export interface PerChatSlice {
  lastThread: LastThread | null;
  setLastThread: (thread: LastThread) => void;
  // Selection chips for a chat's input; serialized into the prompt at send.
  composerSelectionsByChat: Record<string, ComposerSelection[]>;
  addComposerSelection: (chatId: string, selection: ComposerSelection) => void;
  removeComposerSelection: (chatId: string, index: number) => void;
  clearComposerSelections: (chatId: string) => void;
  // Title-bar working set (explicitly opened); sidebar is the full archive.
  chatTabs: string[];
  openChatTab: (chatId: string) => void;
  closeChatTab: (chatId: string) => void;
}

export function forgetPerChatState(
  state: UIStoreState,
  isForgotten: (chatId: string) => boolean,
): Pick<PerChatSlice, 'composerSelectionsByChat' | 'chatTabs' | 'lastThread'> {
  return {
    composerSelectionsByChat: Object.fromEntries(
      Object.entries(state.composerSelectionsByChat).filter(([id]) => !isForgotten(id)),
    ),
    chatTabs: state.chatTabs.filter((id) => !isForgotten(id)),
    lastThread: state.lastThread && isForgotten(state.lastThread.id) ? null : state.lastThread,
  };
}

export const createPerChatSlice: StateCreator<
  UIStoreState,
  [['zustand/persist', unknown]],
  [],
  PerChatSlice
> = (set, get) => ({
  lastThread: null,
  setLastThread: (lastThread) => set({ lastThread }),

  composerSelectionsByChat: {},
  addComposerSelection: (chatId, selection) =>
    set((state) => ({
      composerSelectionsByChat: {
        ...state.composerSelectionsByChat,
        [chatId]: [...(state.composerSelectionsByChat[chatId] ?? []), selection],
      },
    })),
  removeComposerSelection: (chatId, index) =>
    set((state) => ({
      composerSelectionsByChat: {
        ...state.composerSelectionsByChat,
        [chatId]: (state.composerSelectionsByChat[chatId] ?? []).filter((_, i) => i !== index),
      },
    })),
  clearComposerSelections: (chatId) =>
    set((state) => ({
      composerSelectionsByChat: { ...state.composerSelectionsByChat, [chatId]: [] },
    })),

  chatTabs: [],
  openChatTab: (chatId) => {
    const { chatTabs } = get();
    if (chatTabs.includes(chatId)) return;
    set({ chatTabs: [...chatTabs, chatId] });
  },
  closeChatTab: (chatId) => {
    const { chatTabs } = get();
    if (!chatTabs.includes(chatId)) return;
    set({ chatTabs: chatTabs.filter((id) => id !== chatId) });
  },
});
