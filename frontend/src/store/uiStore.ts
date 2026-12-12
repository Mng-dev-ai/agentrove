import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { TileId } from '@/types/ui.types';
import { clearTerminalStorage } from '@/utils/terminal';
import { EMPTY_SIDEBAR_FILTERS } from '@/store/sidebarFilters';
import {
  SIDEBAR_SECTIONS,
  createPreferencesSlice,
  isPalette,
  type PreferencesSlice,
  type SidebarSection,
} from '@/store/uiSlices/preferences';
import { createOverlaysSlice, type OverlaysSlice } from '@/store/uiSlices/overlays';
import {
  createPerChatSlice,
  forgetPerChatState,
  type PerChatSlice,
} from '@/store/uiSlices/perChat';
import {
  createWorkspaceSlice,
  forgetWorkspaceChats,
  type WorkspaceSlice,
} from '@/store/uiSlices/workspace';

export {
  MIN_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  DEFAULT_SIDEBAR_WIDTH,
  clampSidebarWidth,
  selectAppliedTheme,
  type SidebarSection,
} from '@/store/uiSlices/preferences';
export type { MenuPosition, ChatMenu, ChannelMenu } from '@/store/uiSlices/overlays';
export type {
  EditorCodeSelection,
  ChatTextSelection,
  ComposerSelection,
} from '@/store/uiSlices/perChat';
export {
  sessionPanelOpenFor,
  openSessionPanelTiles,
  type ReadOnlyFileTarget,
  type FileOpenTarget,
} from '@/store/uiSlices/workspace';

export type UIStoreState = PreferencesSlice &
  OverlaysSlice &
  PerChatSlice &
  WorkspaceSlice & {
    // Drop deleted chats' workspace/editor/terminal state so localStorage doesn't grow forever.
    cleanupChats: (isForgotten: (chatId: string) => boolean) => void;
  };

type LegacyPersistedUIState = Omit<
  Partial<UIStoreState>,
  'openTabs' | 'visibleLayout' | 'splitChatIds'
> & {
  secondaryChatId?: string | null;
  openTabs?: string[];
  visibleLayout?: string[][];
};

export function migrateUIState(persisted: unknown, version: number): unknown {
  if (version !== 0 || !persisted || typeof persisted !== 'object') return persisted;
  const stored = persisted as LegacyPersistedUIState;
  const migrateTile = (tileId: string): TileId | null => {
    if (tileId === 'agent:primary') return 'agent:primary';
    if (tileId === 'diff' || tileId === 'editor' || tileId === 'terminal') return tileId;
    if (tileId === 'agent:secondary') return 'agent:split-1';
    if (tileId === 'diff:secondary') return 'diff:split-1';
    if (tileId === 'editor:secondary') return 'editor:split-1';
    if (tileId === 'terminal:secondary') return 'terminal:split-1';
    return null;
  };
  const migrateTiles = (tileIds: string[]): TileId[] =>
    tileIds.map(migrateTile).filter((tileId) => tileId !== null);
  const { secondaryChatId, ...rest } = stored;
  return {
    ...rest,
    splitChatIds: secondaryChatId ? [secondaryChatId] : [],
    ...(stored.openTabs ? { openTabs: migrateTiles(stored.openTabs) } : {}),
    ...(stored.visibleLayout
      ? { visibleLayout: stored.visibleLayout.map(migrateTiles).filter((row) => row.length > 0) }
      : {}),
  };
}

export const useUIStore = create<UIStoreState>()(
  persist(
    (set, get, api) => ({
      ...createPreferencesSlice(set, get, api),
      ...createOverlaysSlice(set, get, api),
      ...createPerChatSlice(set, get, api),
      ...createWorkspaceSlice(set, get, api),

      cleanupChats: (isForgotten) => {
        const workspace = forgetWorkspaceChats(get, isForgotten);
        set({ ...workspace, ...forgetPerChatState(get(), isForgotten) });
        clearTerminalStorage(isForgotten);
      },
    }),
    {
      name: 'ui-storage',
      partialize: (state) => ({
        theme: state.theme,
        lightTheme: state.lightTheme,
        darkTheme: state.darkTheme,
        sidebarOpen: state.sidebarOpen,
        sidebarWidth: state.sidebarWidth,
        sessionPanelOpen: state.sessionPanelOpen,
        diffStyle: state.diffStyle,
        codeFontSize: state.codeFontSize,
        transcriptWidth: state.transcriptWidth,
        // Status filters are session-only (empty at mount) — don't persist them.
        sidebarFilters: { ...state.sidebarFilters, statuses: [] },
        collapsedSidebarSections: state.collapsedSidebarSections,
        lastThread: state.lastThread,
        splitChatIds: state.splitChatIds,
        splitSessionPanelChatIds: state.splitSessionPanelChatIds,
        // Live workspace + currentWorkspaceChatId so refresh doesn't reset layout.
        openTabs: state.openTabs,
        visibleLayout: state.visibleLayout,
        currentWorkspaceChatId: state.currentWorkspaceChatId,
        editorByChat: state.editorByChat,
        chatTabs: state.chatTabs,
      }),
      version: 1,
      migrate: migrateUIState,
      // Backfill new filter fields (e.g. groupBy) the shallow merge would leave undefined.
      merge: (persisted, current) => {
        const stored = persisted as Partial<UIStoreState> | undefined;
        return {
          ...current,
          ...stored,
          // Stored themes can name palettes this build doesn't ship (e.g. after a rollback)
          theme:
            stored?.theme === 'system' || isPalette(stored?.theme) ? stored.theme : current.theme,
          lightTheme: isPalette(stored?.lightTheme) ? stored.lightTheme : current.lightTheme,
          darkTheme: isPalette(stored?.darkTheme) ? stored.darkTheme : current.darkTheme,
          sidebarFilters: { ...EMPTY_SIDEBAR_FILTERS, ...stored?.sidebarFilters },
          // Stored state can name sections the sidebar no longer has
          collapsedSidebarSections: ((stored?.collapsedSidebarSections ?? []) as string[]).filter(
            (section): section is SidebarSection =>
              (SIDEBAR_SECTIONS as readonly string[]).includes(section),
          ),
        };
      },
    },
  ),
);
