import type { StateCreator } from 'zustand';
import type { Chat } from '@/types/chat.types';
import type { Channel } from '@/types/channel.types';
import type { MenuMode } from '@/components/ui/command-menu/commandRegistry';
import type { UIStoreState } from '@/store/uiStore';

export type MenuPosition = { top: number } & ({ left: number } | { right: number });

export interface ChatMenu {
  chat: Chat;
  position: MenuPosition;
  source: 'sidebar' | 'pane';
}

export interface ChannelMenu {
  channel: Channel;
  position: MenuPosition;
  source: 'sidebar' | 'title';
}

export interface OverlaysSlice {
  chatMenu: ChatMenu | null;
  setChatMenu: (menu: ChatMenu | null) => void;
  toggleChatMenu: (menu: ChatMenu) => void;
  channelMenu: ChannelMenu | null;
  setChannelMenu: (menu: ChannelMenu | null) => void;
  toggleChannelMenu: (menu: ChannelMenu) => void;
  commandMenuOpen: boolean;
  setCommandMenuOpen: (open: boolean) => void;
  // Mode-switch commands set this; CommandMenu consumes it on next open.
  pendingMenuMode: MenuMode | null;
  setPendingMenuMode: (mode: MenuMode | null) => void;
  subThreadDialogOpen: boolean;
  setSubThreadDialogOpen: (open: boolean) => void;
  createPRDialogOpen: boolean;
  setCreatePRDialogOpen: (open: boolean) => void;
  createBranchDialogOpen: boolean;
  setCreateBranchDialogOpen: (open: boolean) => void;
  createCommitDialogOpen: boolean;
  setCreateCommitDialogOpen: (open: boolean) => void;
}

export const createOverlaysSlice: StateCreator<
  UIStoreState,
  [['zustand/persist', unknown]],
  [],
  OverlaysSlice
> = (set, get) => ({
  chatMenu: null,
  setChatMenu: (chatMenu) => set({ chatMenu }),
  toggleChatMenu: (menu) => {
    const open = get().chatMenu;
    const same = open?.source === menu.source && open.chat.id === menu.chat.id;
    set({ chatMenu: same ? null : menu });
  },
  channelMenu: null,
  setChannelMenu: (channelMenu) => set({ channelMenu }),
  toggleChannelMenu: (menu) => {
    const open = get().channelMenu;
    const same = open?.source === menu.source && open.channel.id === menu.channel.id;
    set({ channelMenu: same ? null : menu });
  },
  commandMenuOpen: false,
  setCommandMenuOpen: (open) => set({ commandMenuOpen: open }),
  pendingMenuMode: null,
  setPendingMenuMode: (mode) => set({ pendingMenuMode: mode }),
  subThreadDialogOpen: false,
  setSubThreadDialogOpen: (open) => set({ subThreadDialogOpen: open }),
  createPRDialogOpen: false,
  setCreatePRDialogOpen: (open) => set({ createPRDialogOpen: open }),
  createBranchDialogOpen: false,
  setCreateBranchDialogOpen: (open) => set({ createBranchDialogOpen: open }),
  createCommitDialogOpen: false,
  setCreateCommitDialogOpen: (open) => set({ createCommitDialogOpen: open }),
});
