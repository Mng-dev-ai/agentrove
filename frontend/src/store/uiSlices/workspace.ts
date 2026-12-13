import type { StateCreator } from 'zustand';
import type {
  SplitViewState,
  SplitViewActions,
  TileId,
  AgentTileId,
  SplitSlot,
  WorkspaceLayout,
} from '@/types/ui.types';
import { MAX_CHAT_PANES } from '@/types/ui.types';
import type { DiffMode } from '@/types/sandbox.types';
import { MOBILE_BREAKPOINT } from '@/config/constants';
import {
  activeSplitSlot,
  agentTileFor,
  isSplitTile,
  paintedLayout,
  splitAgentTile,
  splitSlotOfTile,
  tileIdToViewType,
  viewTypeToTileId,
} from '@/utils/tileHelpers';
import { getInitialSidebarState } from '@/store/uiSlices/preferences';
import type { UIStoreState } from '@/store/uiStore';

export interface ForeignFileTarget {
  kind: 'foreign';
  path: string;
  relPath: string;
  workspaceName: string;
  workspaceRoot: string;
  sandboxId: string;
}

export interface OutsideFileTarget {
  kind: 'outside';
  path: string;
}

export type ReadOnlyFileTarget = ForeignFileTarget | OutsideFileTarget;

export type FileOpenTarget = { kind: 'local'; path: string } | ReadOnlyFileTarget;

interface PendingFileOpen {
  target: FileOpenTarget;
  chatId: string | undefined;
  line?: number;
  // Bumps so re-opening the same path/line still focuses after scroll-away.
  nonce: number;
}

export type WorkspaceSlice = SplitViewState &
  SplitViewActions & {
    // Desktop preference (persisted); phones use the transient mobileSessionPanelOpen.
    sessionPanelOpen: boolean;
    // Split panes' open panels, keyed by chat so the state follows a chat across slots.
    splitSessionPanelChatIds: string[];
    mobileSessionPanelOpen: boolean;
    toggleSessionPanel: (agentTile?: AgentTileId) => void;
    closeMobileSessionPanel: () => void;
    // chatId binds the jump to one editor tile; undefined = landing editor.
    pendingFileOpen: PendingFileOpen | null;
    // Monotonic — consumers null pendingFileOpen, so its nonce can't seed the next.
    fileOpenNonce: number;
    openFileInEditor: (
      target: string | FileOpenTarget,
      chatId: string | undefined,
      line?: number,
      split?: boolean,
    ) => void;
    // Diff tab to select when that chat's diff view next renders.
    pendingDiffMode: { chatId: string; mode: DiffMode } | null;
    // Page the browser tile of that chat's pane navigates to once its socket is live.
    pendingBrowserUrl: { chatId: string; url: string } | null;
    openUrlInBrowser: (chatId: string, url: string) => void;
  };

const isDesktop = (): boolean =>
  typeof window !== 'undefined' && window.innerWidth >= MOBILE_BREAKPOINT;

function splitSlotAt(index: number): SplitSlot {
  if (index === 0) return 1;
  if (index === 1) return 2;
  return 3;
}

function agentGridFor(paneCount: number): TileId[][] {
  if (paneCount === 2) return [['agent:primary', 'agent:split-1']];
  if (paneCount === 3) return [['agent:primary', 'agent:split-1', 'agent:split-2']];
  if (paneCount === 4) {
    return [
      ['agent:primary', 'agent:split-1'],
      ['agent:split-2', 'agent:split-3'],
    ];
  }
  return [['agent:primary']];
}

function rebuildSplitGrid(
  state: UIStoreState,
  splitChatIds: string[],
): Pick<UIStoreState, 'openTabs' | 'visibleLayout'> {
  const visibleLayout = agentGridFor(1 + splitChatIds.length);
  const agentTiles = visibleLayout.flat();
  return {
    openTabs: [...state.openTabs, ...agentTiles.filter((tile) => !state.openTabs.includes(tile))],
    visibleLayout,
  };
}

function filterLayout(layout: TileId[][], keep: (tileId: TileId) => boolean): TileId[][] {
  return layout.map((row) => row.filter(keep)).filter((row) => row.length > 0);
}

function appendToLastRow(layout: TileId[][], tileId: TileId): TileId[][] {
  if (layout.length === 0) return [[tileId]];
  return layout.map((row, i) => (i === layout.length - 1 ? [...row, tileId] : row));
}

function insertBeside(layout: TileId[][], anchor: TileId, tileId: TileId): TileId[][] {
  if (!layout.flat().includes(anchor)) return appendToLastRow(layout, tileId);
  return layout.map((row) => row.flatMap((tile) => (tile === anchor ? [tile, tileId] : [tile])));
}

function lastVisibleTile(layout: TileId[][]): TileId {
  const flat = layout.flat();
  return flat[flat.length - 1];
}

// Persist without split-chat tiles so an all-split layout can't collapse empty.
function ownTabs(openTabs: TileId[], visibleLayout: TileId[][]): WorkspaceLayout {
  const layout = filterLayout(visibleLayout, (t) => !isSplitTile(t));
  return {
    openTabs: openTabs.filter((t) => !isSplitTile(t)),
    visibleLayout: layout.length ? layout : [['agent:primary']],
  };
}

// Drop jumps for a chat whose pane is going away (would fire in the wrong tile).
function clearJumpsForChat(state: UIStoreState, chatId: string | null): Partial<UIStoreState> {
  const cleared: Partial<UIStoreState> = {};
  if (state.pendingFileOpen?.chatId === chatId) cleared.pendingFileOpen = null;
  if (state.pendingBrowserUrl?.chatId === chatId) cleared.pendingBrowserUrl = null;
  return cleared;
}

// Split tiles own their slot's chat; primary tiles own the rest (and the landing editor).
function tileOwnsChat(state: UIStoreState, tileId: TileId, chatId: string | undefined): boolean {
  const slot = splitSlotOfTile(tileId);
  return slot
    ? chatId === state.splitChatIds[slot - 1]
    : !chatId || !state.splitChatIds.includes(chatId);
}

// Only the tile that would claim the jump clears it.
function clearJumpsForTile(state: UIStoreState, tileId: TileId): Partial<UIStoreState> {
  const view = tileIdToViewType(tileId);
  const { pendingFileOpen, pendingBrowserUrl } = state;
  if (view === 'editor' && pendingFileOpen && tileOwnsChat(state, tileId, pendingFileOpen.chatId)) {
    return { pendingFileOpen: null };
  }
  if (
    view === 'browser' &&
    pendingBrowserUrl &&
    tileOwnsChat(state, tileId, pendingBrowserUrl.chatId)
  ) {
    return { pendingBrowserUrl: null };
  }
  return {};
}

// Drop the browser jump once no open tab is the browser tile that would claim it.
function clearBrowserJumpUnlessOpen(
  state: UIStoreState,
  openTabs: TileId[],
): Partial<UIStoreState> {
  const jump = state.pendingBrowserUrl;
  if (!jump) return {};
  const claimable = openTabs.some(
    (tile) => tileIdToViewType(tile) === 'browser' && tileOwnsChat(state, tile, jump.chatId),
  );
  return claimable ? {} : { pendingBrowserUrl: null };
}

function compactTileAfter(tileId: TileId, closedSlot: SplitSlot): TileId | null {
  const slot = splitSlotOfTile(tileId);
  if (!slot || slot < closedSlot) return tileId;
  if (slot === closedSlot) return null;
  return `${tileIdToViewType(tileId)}:split-${(slot - 1) as SplitSlot}`;
}

function promotedTile(tileId: TileId): TileId | null {
  const slot = splitSlotOfTile(tileId);
  if (!slot) return null;
  if (slot === 1) return viewTypeToTileId(tileIdToViewType(tileId), null);
  return compactTileAfter(tileId, 1);
}

function compactLayout(layout: TileId[][], closedSlot: SplitSlot): TileId[][] {
  return layout
    .map((row) =>
      row.map((tile) => compactTileAfter(tile, closedSlot)).filter((tile) => tile !== null),
    )
    .filter((row) => row.length > 0);
}

type SessionPanelState = Pick<
  UIStoreState,
  'sessionPanelOpen' | 'splitSessionPanelChatIds' | 'splitChatIds'
>;

export function sessionPanelOpenFor(state: SessionPanelState, agentTile: AgentTileId): boolean {
  const slot = splitSlotOfTile(agentTile);
  if (!slot) return state.sessionPanelOpen;
  const chatId = state.splitChatIds[slot - 1];
  return !!chatId && state.splitSessionPanelChatIds.includes(chatId);
}

export function openSessionPanelTiles(state: SessionPanelState): AgentTileId[] {
  const agentTiles: AgentTileId[] = [
    'agent:primary',
    ...state.splitChatIds.map((_, index) => splitAgentTile(splitSlotAt(index))),
  ];
  return agentTiles.filter((agentTile) => sessionPanelOpenFor(state, agentTile));
}

export function forgetWorkspaceChats(
  get: () => UIStoreState,
  isForgotten: (chatId: string) => boolean,
): Pick<WorkspaceSlice, 'editorByChat' | 'layoutsByChat' | 'splitSessionPanelChatIds'> {
  const { currentWorkspaceChatId, splitChatIds } = get();
  // Reset detaches the live layout so a later load can't re-stash the deleted chat.
  if (currentWorkspaceChatId && isForgotten(currentWorkspaceChatId)) {
    get().resetWorkspace();
  } else {
    for (const chatId of splitChatIds) {
      if (isForgotten(chatId)) get().closeSplitChat(chatId);
    }
  }
  const state = get();
  return {
    editorByChat: Object.fromEntries(
      Object.entries(state.editorByChat).filter(([id]) => !isForgotten(id)),
    ),
    layoutsByChat: Object.fromEntries(
      Object.entries(state.layoutsByChat).filter(([id]) => !isForgotten(id)),
    ),
    splitSessionPanelChatIds: state.splitSessionPanelChatIds.filter((id) => !isForgotten(id)),
  };
}

export const createWorkspaceSlice: StateCreator<
  UIStoreState,
  [['zustand/persist', unknown]],
  [],
  WorkspaceSlice
> = (set, get) => ({
  sessionPanelOpen: getInitialSidebarState(),
  splitSessionPanelChatIds: [],
  mobileSessionPanelOpen: false,
  toggleSessionPanel: (agentTile = get().activeAgentTile) => {
    if (isDesktop()) {
      const state = get();
      const open = !sessionPanelOpenFor(state, agentTile);
      const slot = splitSlotOfTile(agentTile);
      if (slot) {
        const chatId = state.splitChatIds[slot - 1];
        if (!chatId) return;
        set({
          splitSessionPanelChatIds: open
            ? [...state.splitSessionPanelChatIds, chatId]
            : state.splitSessionPanelChatIds.filter((id) => id !== chatId),
        });
      } else {
        set({ sessionPanelOpen: open });
      }
      if (open) get().focusTile(agentTile);
      return;
    }
    if (get().mobileSessionPanelOpen) {
      set({ mobileSessionPanelOpen: false });
      return;
    }
    // The panel describes the routed chat, so its actions target the primary pane.
    get().activateTab('agent:primary');
    set({ mobileSessionPanelOpen: true });
  },
  closeMobileSessionPanel: () => set({ mobileSessionPanelOpen: false }),
  pendingFileOpen: null,
  fileOpenNonce: 0,
  pendingDiffMode: null,
  pendingBrowserUrl: null,
  openFileInEditor: (target, chatId, line, split = false) => {
    const state = get();
    const splitIndex = chatId ? state.splitChatIds.indexOf(chatId) : -1;
    const slot = splitIndex >= 0 ? splitSlotAt(splitIndex) : null;
    const tileId = viewTypeToTileId('editor', slot);
    const nonce = state.fileOpenNonce + 1;
    set({
      fileOpenNonce: nonce,
      pendingFileOpen: {
        target: typeof target === 'string' ? { kind: 'local', path: target } : target,
        chatId,
        nonce,
        ...(line != null ? { line } : {}),
      },
      openTabs: state.openTabs.includes(tileId) ? state.openTabs : [...state.openTabs, tileId],
    });
    // Already visible — focus only; activateTab would collapse a split.
    if (state.visibleLayout.flat().includes(tileId)) {
      get().focusTile(tileId);
    } else if (split && isDesktop()) {
      set({ visibleLayout: appendToLastRow(state.visibleLayout, tileId) });
      get().focusTile(tileId);
    } else {
      get().activateTab(tileId);
    }
  },

  openTabs: ['agent:primary'],
  visibleLayout: [['agent:primary']],
  splitChatIds: [],
  activeAgentTile: 'agent:primary',
  focusedTile: null,
  layoutsByChat: {},
  editorByChat: {},
  currentWorkspaceChatId: null,
  mountedSurfaceId: null,
  handledPaneRequests: [],

  setMountedSurface: (id) =>
    set({ mountedSurfaceId: id, handledPaneRequests: [], pendingBrowserUrl: null }),

  revealBrowserForAgent: (chatId, channelId) => {
    if (!isDesktop()) return;
    const state = get();
    const owner = channelId ?? chatId;
    const splitIndex = state.splitChatIds.indexOf(chatId);
    let slot: SplitSlot | null;
    if (state.mountedSurfaceId === owner) slot = null;
    else if (!channelId && state.mountedSurfaceId !== null && splitIndex >= 0)
      slot = splitSlotAt(splitIndex);
    else return;
    const anchor = slot ? splitAgentTile(slot) : 'agent:primary';
    const tileId = viewTypeToTileId('browser', slot);
    const visible = state.visibleLayout.flat();
    if (!visible.includes(anchor)) return;
    const handled = state.handledPaneRequests.includes(owner);
    if (visible.includes(tileId)) {
      if (!handled) set({ handledPaneRequests: [...state.handledPaneRequests, owner] });
      return;
    }
    if (handled) return;
    set({
      openTabs: state.openTabs.includes(tileId) ? state.openTabs : [...state.openTabs, tileId],
      visibleLayout: insertBeside(state.visibleLayout, anchor, tileId),
      handledPaneRequests: [...state.handledPaneRequests, owner],
    });
  },

  openUrlInBrowser: (chatId, url) => {
    const state = get();
    const splitIndex = state.splitChatIds.indexOf(chatId);
    const slot = splitIndex >= 0 ? splitSlotAt(splitIndex) : null;
    const anchor = slot ? splitAgentTile(slot) : 'agent:primary';
    set({ pendingBrowserUrl: { chatId, url } });
    if (!isDesktop()) {
      get().toggleView('browser', false, anchor);
      return;
    }
    const tileId = viewTypeToTileId('browser', slot);
    set({
      openTabs: state.openTabs.includes(tileId) ? state.openTabs : [...state.openTabs, tileId],
      visibleLayout: state.visibleLayout.flat().includes(tileId)
        ? state.visibleLayout
        : insertBeside(state.visibleLayout, anchor, tileId),
      focusedTile: tileId,
      activeAgentTile: anchor,
    });
  },

  activateTab: (tileId) => {
    const state = get();
    if (!state.openTabs.includes(tileId)) return;
    set({
      visibleLayout: [[tileId]],
      focusedTile: tileId,
      activeAgentTile: agentTileFor(tileId),
      mobileSessionPanelOpen: false,
    });
  },

  focusTile: (tileId) => {
    if (get().focusedTile === tileId) return;
    // activeAgentTile is always-defined coarsening of nullable focusedTile.
    set({
      focusedTile: tileId,
      activeAgentTile: agentTileFor(tileId),
      mobileSessionPanelOpen: false,
    });
  },

  toggleView: (view, toggle, agentTile = get().activeAgentTile) => {
    const state = get();
    // Agent is never torn down; toggle closes split or re-focuses primary.
    if (view === 'agent') {
      if (toggle && state.splitChatIds.length > 0) get().closeSplitChat();
      else get().activateTab('agent:primary');
      return;
    }
    const slot = activeSplitSlot(agentTile, state.splitChatIds);
    const tileId = viewTypeToTileId(view, slot);
    // Mobile: one view; re-tap returns to its pane's agent.
    if (!isDesktop()) {
      const owner = agentTileFor(tileId);
      const painted = paintedLayout(state.visibleLayout, state.focusedTile, true)[0]?.[0];
      const target = toggle && painted === tileId ? owner : tileId;
      // Keep the agents in openTabs so activateTab can switch back.
      const openTabs = [...new Set<TileId>(['agent:primary', owner, target])];
      set({
        openTabs,
        ...clearBrowserJumpUnlessOpen(state, openTabs),
        visibleLayout: [[target]],
        focusedTile: target,
        activeAgentTile: agentTileFor(target),
        mobileSessionPanelOpen: false,
      });
      return;
    }
    if (state.splitChatIds.length > 0) {
      const visible = state.visibleLayout.flat().includes(tileId);
      if (visible && toggle) {
        get().removeTab(tileId);
      } else if (visible) {
        get().focusTile(tileId);
      } else {
        set({
          openTabs: state.openTabs.includes(tileId) ? state.openTabs : [...state.openTabs, tileId],
          visibleLayout: insertBeside(state.visibleLayout, agentTileFor(tileId), tileId),
          focusedTile: tileId,
          activeAgentTile: agentTileFor(tileId),
        });
      }
      return;
    }
    if (state.openTabs.includes(tileId)) {
      // Toggle by visibility: on-screen closes; background resurfaces.
      if (toggle && state.visibleLayout.flat().includes(tileId)) get().removeTab(tileId);
      else get().activateTab(tileId);
    } else {
      set({ openTabs: [...state.openTabs, tileId] });
      get().activateTab(tileId);
    }
  },

  addViewToSplit: (view, direction, agentTile = get().activeAgentTile) => {
    const state = get();
    const slot = activeSplitSlot(agentTile, state.splitChatIds);
    const tileId = viewTypeToTileId(view, slot);
    // Already visible → focus only; else row = beside last, column = new row.
    const visibleLayout = state.visibleLayout.flat().includes(tileId)
      ? state.visibleLayout
      : direction === 'row'
        ? appendToLastRow(state.visibleLayout, tileId)
        : [...state.visibleLayout, [tileId]];
    set({
      openTabs: state.openTabs.includes(tileId) ? state.openTabs : [...state.openTabs, tileId],
      visibleLayout,
      focusedTile: tileId,
      activeAgentTile: agentTileFor(tileId),
    });
  },

  removeTab: (tileId) => {
    const state = get();
    // agent:primary can't close; split agent tears down its chat pane.
    if (tileId === 'agent:primary' || !state.openTabs.includes(tileId)) return;
    const splitSlot = splitSlotOfTile(tileId);
    if (tileIdToViewType(tileId) === 'agent' && splitSlot) {
      get().closeSplitChat(state.splitChatIds[splitSlot - 1]);
      return;
    }
    const openTabs = state.openTabs.filter((t) => t !== tileId);
    let visibleLayout = filterLayout(state.visibleLayout, (t) => t !== tileId);
    // Never empty the viewport — fall back to this chat's agent pane.
    if (visibleLayout.length === 0) {
      const owner = agentTileFor(tileId);
      visibleLayout = [[openTabs.includes(owner) ? owner : 'agent:primary']];
    }
    const patch: Partial<UIStoreState> = {
      openTabs,
      visibleLayout,
      ...clearJumpsForTile(state, tileId),
    };
    if (state.focusedTile === tileId) {
      const owner = agentTileFor(tileId);
      const next = visibleLayout.flat().includes(owner) ? owner : lastVisibleTile(visibleLayout);
      patch.focusedTile = next;
      patch.activeAgentTile = agentTileFor(next);
    }
    set(patch);
  },

  // Single agent view, no split; detaches so the next chat restores its tabs.
  resetWorkspace: () =>
    set({
      openTabs: ['agent:primary'],
      visibleLayout: [['agent:primary']],
      splitChatIds: [],
      splitSessionPanelChatIds: [],
      activeAgentTile: 'agent:primary',
      focusedTile: null,
      currentWorkspaceChatId: null,
    }),

  loadWorkspaceForChat: (chatId) => {
    // Before loading so same-chat rehydrate still keeps the title tab.
    get().openChatTab(chatId);
    get().loadWorkspace(chatId);
  },

  loadWorkspace: (workspaceId) => {
    const state = get();
    if (state.currentWorkspaceChatId === workspaceId) return;
    const layoutsByChat = { ...state.layoutsByChat };
    if (state.currentWorkspaceChatId) {
      layoutsByChat[state.currentWorkspaceChatId] = ownTabs(state.openTabs, state.visibleLayout);
    }
    const restored = layoutsByChat[workspaceId] ?? {
      openTabs: ['agent:primary'],
      visibleLayout: [['agent:primary']],
    };
    set({
      layoutsByChat,
      currentWorkspaceChatId: workspaceId,
      openTabs: restored.openTabs,
      visibleLayout: restored.visibleLayout,
    });
  },

  showConversation: (workspaceId) => {
    const state = get();
    if (state.currentWorkspaceChatId !== workspaceId) {
      const agentOnly: WorkspaceLayout = {
        openTabs: ['agent:primary'],
        visibleLayout: [['agent:primary']],
      };
      set({ layoutsByChat: { ...state.layoutsByChat, [workspaceId]: agentOnly } });
      return;
    }
    // Split chats stay open as background tabs, as activateTab leaves them.
    const openTabs: TileId[] = ['agent:primary', ...state.openTabs.filter(isSplitTile)];
    set({
      openTabs,
      ...clearBrowserJumpUnlessOpen(state, openTabs),
      visibleLayout: [['agent:primary']],
      focusedTile: 'agent:primary',
      activeAgentTile: 'agent:primary',
      mobileSessionPanelOpen: false,
    });
  },

  stashWorkspace: () => {
    const state = get();
    if (!state.currentWorkspaceChatId) return;
    set({
      layoutsByChat: {
        ...state.layoutsByChat,
        [state.currentWorkspaceChatId]: ownTabs(state.openTabs, state.visibleLayout),
      },
    });
  },

  openChatInSplit: (chatId) => {
    const state = get();
    const existingIndex = state.splitChatIds.indexOf(chatId);
    if (existingIndex >= 0) {
      get().openChatTab(chatId);
      if (!isDesktop()) return;
      const tile = splitAgentTile(splitSlotAt(existingIndex));
      set(rebuildSplitGrid(state, state.splitChatIds));
      get().focusTile(tile);
      return;
    }
    if (state.splitChatIds.length >= MAX_CHAT_PANES - 1) return;
    // Join working set so the chat stays in the tab strip after split closes.
    get().openChatTab(chatId);
    const splitChatIds = [...state.splitChatIds, chatId];
    const resetFocus: Pick<UIStoreState, 'activeAgentTile' | 'focusedTile'> = {
      activeAgentTile: 'agent:primary',
      focusedTile: null,
    };
    if (!isDesktop()) {
      set({ splitChatIds, ...resetFocus });
      return;
    }
    set({
      splitChatIds,
      ...rebuildSplitGrid(state, splitChatIds),
      ...resetFocus,
    });
  },

  openSideQuestion: (chatId, askingChatId) => {
    const { splitChatIds } = get();
    if (!splitChatIds.includes(chatId) && splitChatIds.length >= MAX_CHAT_PANES - 1) {
      const evictable = splitChatIds.filter((id) => id !== askingChatId);
      get().closeSplitChat(evictable[evictable.length - 1]);
    }
    get().openChatInSplit(chatId);
    if (isDesktop()) return;
    const state = get();
    set(rebuildSplitGrid(state, state.splitChatIds));
    get().focusTile(splitAgentTile(splitSlotAt(state.splitChatIds.indexOf(chatId))));
  },

  rebuildSplitLayout: () => {
    const state = get();
    if (state.splitChatIds.length === 0) return;
    const grid = rebuildSplitGrid(state, state.splitChatIds);
    // A restored workspace is stored without split tiles; keep its own tiles beside their neighbours.
    const ownTiles = state.visibleLayout.flat().filter((tile) => !isSplitTile(tile));
    let visibleLayout = grid.visibleLayout;
    ownTiles.forEach((tile, i) => {
      if (visibleLayout.flat().includes(tile)) return;
      visibleLayout = insertBeside(visibleLayout, ownTiles[i - 1] ?? 'agent:primary', tile);
    });
    set({ ...grid, visibleLayout });
  },

  promoteFirstSplit: () => {
    const state = get();
    const closedChatId = state.currentWorkspaceChatId;
    const [promotedChatId, ...splitChatIds] = state.splitChatIds;
    if (!closedChatId || !promotedChatId) return;
    const openTabs = state.openTabs.map(promotedTile).filter((tile) => tile !== null);
    let visibleLayout = state.visibleLayout
      .map((row) => row.map(promotedTile).filter((tile) => tile !== null))
      .filter((row) => row.length > 0);
    if (visibleLayout.length === 0) visibleLayout = agentGridFor(1 + splitChatIds.length);
    set({
      layoutsByChat: {
        ...state.layoutsByChat,
        [closedChatId]: ownTabs(state.openTabs, state.visibleLayout),
      },
      currentWorkspaceChatId: promotedChatId,
      splitChatIds,
      sessionPanelOpen: state.splitSessionPanelChatIds.includes(promotedChatId),
      splitSessionPanelChatIds: state.splitSessionPanelChatIds.filter(
        (id) => id !== promotedChatId,
      ),
      openTabs,
      visibleLayout,
      focusedTile: state.focusedTile ? promotedTile(state.focusedTile) : null,
      activeAgentTile: agentTileFor(promotedTile(state.activeAgentTile) ?? 'agent:primary'),
      ...clearJumpsForChat(state, closedChatId),
    });
  },

  closeSplitChat: (chatId) => {
    const state = get();
    if (chatId === undefined) {
      if (state.splitChatIds.length === 0 && !state.openTabs.some(isSplitTile)) return;
      const openTabs = state.openTabs.filter((tile) => !isSplitTile(tile));
      let visibleLayout = filterLayout(state.visibleLayout, (tile) => !isSplitTile(tile));
      if (visibleLayout.length === 0) visibleLayout = [['agent:primary']];
      const clearJump = state.pendingFileOpen?.chatId
        ? state.splitChatIds.includes(state.pendingFileOpen.chatId)
        : false;
      const clearBrowserJump = state.pendingBrowserUrl
        ? state.splitChatIds.includes(state.pendingBrowserUrl.chatId)
        : false;
      set({
        splitChatIds: [],
        splitSessionPanelChatIds: [],
        handledPaneRequests: state.handledPaneRequests.filter(
          (id) => !state.splitChatIds.includes(id),
        ),
        openTabs,
        visibleLayout,
        activeAgentTile: 'agent:primary',
        focusedTile: null,
        ...(clearJump ? { pendingFileOpen: null } : {}),
        ...(clearBrowserJump ? { pendingBrowserUrl: null } : {}),
      });
      return;
    }

    const index = state.splitChatIds.indexOf(chatId);
    if (index < 0) return;
    const closedSlot = splitSlotAt(index);
    const splitChatIds = state.splitChatIds.filter((id) => id !== chatId);
    const openTabs = state.openTabs
      .map((tile) => compactTileAfter(tile, closedSlot))
      .filter((tile) => tile !== null);
    let visibleLayout = compactLayout(state.visibleLayout, closedSlot);
    if (visibleLayout.length === 0) visibleLayout = [['agent:primary']];

    const compactedFocus = state.focusedTile
      ? compactTileAfter(state.focusedTile, closedSlot)
      : null;
    let focusedTile = compactedFocus;
    const compactedActive = compactTileAfter(state.activeAgentTile, closedSlot);
    let activeAgentTile = compactedActive ? agentTileFor(compactedActive) : 'agent:primary';
    if (state.focusedTile && !compactedFocus) {
      focusedTile = isDesktop() ? lastVisibleTile(visibleLayout) : 'agent:primary';
      activeAgentTile = agentTileFor(focusedTile);
    }
    set({
      splitChatIds,
      splitSessionPanelChatIds: state.splitSessionPanelChatIds.filter((id) => id !== chatId),
      handledPaneRequests: state.handledPaneRequests.filter((id) => id !== chatId),
      openTabs,
      visibleLayout,
      focusedTile,
      activeAgentTile,
      ...clearJumpsForChat(state, chatId),
    });
  },
});
