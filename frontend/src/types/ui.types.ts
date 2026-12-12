import type { ComponentType } from 'react';
import type { AgentKind, Chat } from './chat.types';
import type { ToolAggregate } from './tools.types';

export type ToolComponent = ComponentType<{ tool: ToolAggregate; chatId?: string }>;

// Each theme rides a light or dark base (see DARK_PALETTES / useResolvedTheme)
export type Theme =
  | 'light'
  | 'dark'
  | 'system'
  | 'dim'
  | 'high-contrast'
  | 'high-contrast-light'
  | 'sepia'
  | 'solarized-light'
  | 'solarized-dark'
  | 'nord'
  | 'midnight'
  | 'dracula'
  | 'monokai'
  | 'tokyo-night'
  | 'night-owl'
  | 'palenight'
  | 'catppuccin-latte'
  | 'catppuccin-mocha'
  | 'ember'
  | 'gruvbox'
  | 'gruvbox-light'
  | 'rose-pine'
  | 'rose-pine-dawn'
  | 'everforest'
  | 'kanagawa'
  | 'one-dark'
  | 'one-light'
  | 'ayu-dark'
  | 'ayu-light'
  | 'cyberpunk'
  | 'vercel'
  | 'github'
  | 'github-light'
  | 'vscode-plus'
  | 'xcode'
  | 'raycast'
  | 'notion'
  | 'matrix'
  | 'linear'
  | 'lobster';
export type ResolvedTheme = 'light' | 'dark';
// Palette = Theme without `system`; for Monaco/xterm which can't read CSS vars.
export type Palette = Exclude<Theme, 'system'>;
export type TranscriptWidth = 'narrow' | 'default' | 'wide';
export type ThemeMode = 'light' | 'dark' | 'system';

interface MentionBase {
  name: string;
  path: string;
  description?: string;
}

export type MentionItem =
  | (MentionBase & { type: 'file' | 'chat' | 'member' })
  | (MentionBase & { type: 'model'; agentKind: AgentKind });

export interface ThemeState {
  theme: Theme;
  themePreview: Theme | null;
  lightTheme: Palette;
  darkTheme: Palette;
  toggleTheme: () => void;
  setTheme: (theme: Theme) => void;
  setThemeMode: (mode: ThemeMode) => void;
  setThemePreview: (theme: Theme | null) => void;
  setLightTheme: (palette: Palette) => void;
  setDarkTheme: (palette: Palette) => void;
}

export interface ModelSelectionState {
  modelByChat: Record<string, string>;
  favoriteModelIds: string[];
  selectModel: (chatId: string, modelId: string) => void;
  cleanupChats: (isForgotten: (chatId: string) => boolean) => void;
  toggleFavoriteModel: (modelId: string) => void;
}

export type ViewType = 'agent' | 'diff' | 'editor' | 'terminal' | 'browser';

export const MAX_CHAT_PANES = 4;
export type SplitSlot = 1 | 2 | 3;

// Split tiles use :split-N; primary non-agent tiles stay bare (agent:primary is the exception).
export type AgentTileId = 'agent:primary' | `agent:split-${SplitSlot}`;
export type SplitTileId = `${ViewType}:split-${SplitSlot}`;
export type NonAgentTileId =
  | Exclude<ViewType, 'agent'>
  | Exclude<SplitTileId, `agent:split-${SplitSlot}`>;
export type TileId = AgentTileId | NonAgentTileId;

// 'row' = side by side; 'column' = stacked below.
export type SplitDirection = 'row' | 'column';

// Restored when the chat is revisited.
export interface WorkspaceLayout {
  openTabs: TileId[];
  visibleLayout: TileId[][];
}

export interface EditorPaneState {
  open: string[];
  selected: string | null;
}

export interface SplitViewState {
  // Always includes at least 'agent:primary'. Hidden open tiles stay mounted (editor/terminal state).
  openTabs: TileId[];
  // Rows of tiles (stack vertically; tiles in a row sit side by side). Always ≥1 tile.
  visibleLayout: TileId[][];
  // Chats in the three additional panes; primary is the route param.
  splitChatIds: string[];
  // Last-interacted agent pane — pane-scoped shortcuts (e.g. diff) target this chat.
  activeAgentTile: AgentTileId;
  // Exact last-touched pane (tab highlight). Unlike activeAgentTile, not just primary vs split slot.
  focusedTile: TileId | null;
  // Per-chat saved tabs; excludes split-chat tiles (rebuild effects restore those).
  layoutsByChat: Record<string, WorkspaceLayout>;
  // Per-chat editor tabs; EditorPane loses selection on unmount, so this is persisted.
  // Keyed by chat id (or landing-editor sentinel when no chat).
  editorByChat: Record<string, EditorPaneState>;
  // Which chat owns live openTabs/visibleLayout (save-on-switch).
  currentWorkspaceChatId: string | null;
  // Chat or channel whose page is mounted now; unlike currentWorkspaceChatId, null off those pages.
  mountedSurfaceId: string | null;
  // Owners (chat or channel ids) whose agent browser request was handled this visit.
  handledPaneRequests: string[];
}

export interface SplitViewActions {
  toggleView: (view: ViewType, toggle: boolean, agentTile?: AgentTileId) => void;
  addViewToSplit: (view: ViewType, direction: SplitDirection, agentTile?: AgentTileId) => void;
  removeTab: (tileId: TileId) => void;
  // Single agent view; tears down split chats (when the open chat is forgotten).
  resetWorkspace: () => void;
  // Stash outgoing + restore incoming chat tabs (chat navigation).
  loadWorkspaceForChat: (chatId: string) => void;
  // Stash outgoing + restore incoming tabs for a chat or channel id.
  loadWorkspace: (workspaceId: string) => void;
  // Reset a thread's workspace views to its conversation, now or on next load; splits untouched.
  showConversation: (workspaceId: string) => void;
  // Persist current tabs (leaving the chat page).
  stashWorkspace: () => void;
  openChatInSplit: (chatId: string) => void;
  rebuildSplitLayout: () => void;
  closeSplitChat: (chatId?: string) => void;
  promoteFirstSplit: () => void;
  openSideQuestion: (chatId: string, askingChatId: string) => void;
  activateTab: (tileId: TileId) => void;
  // Sets focusedTile + activeAgentTile so tab and pane clicks stay consistent.
  focusTile: (tileId: TileId) => void;
  setMountedSurface: (id: string | null) => void;
  revealBrowserForAgent: (chatId: string, channelId: string | null) => void;
}

export interface UIState {
  currentChat: Chat | null;
  // One-shot per chat; cleared after first send. PENDING_NEW_CHAT_KEY holds pre-create attaches.
  attachedFilesByChat: Record<string, File[]>;
  sidebarOpen: boolean;
  sidebarWidth: number;
}

export interface UIActions {
  setAttachedFilesForChat: (chatId: string, files: File[]) => void;
  clearAttachedFilesForChat: (chatId: string) => void;
  promoteAttachedFiles: (fromChatId: string, toChatId: string) => void;
  setCurrentChat: (chat: Chat | null) => void;
  setSidebarOpen: (isOpen: boolean) => void;
  setSidebarWidth: (width: number) => void;
}

// Prefixed with __ to guarantee no collision with real chat ids (UUIDs).
export const PENDING_NEW_CHAT_KEY = '__pending_new__';

export interface SlashCommand {
  value: string;
  label: string;
  description?: string;
  hint?: string | null;
}

// The thread the user last had open; `/` reopens it.
export interface LastThread {
  kind: 'chat' | 'channel';
  id: string;
}
