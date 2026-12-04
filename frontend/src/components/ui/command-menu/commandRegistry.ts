import React from 'react';
import toast from 'react-hot-toast';
import type { NavigateFunction } from 'react-router-dom';
import type { QueryClient } from '@tanstack/react-query';
import {
  MessagesSquare,
  MessageSquarePlus,
  MessageSquareShare,
  GitBranch,
  PanelLeftClose,
  GitPullRequest,
  GitCommitHorizontal,
  ArrowUpFromLine,
  ArrowDownFromLine,
  Palette,
  Settings,
} from 'lucide-react';
import { useNewThreadStore } from '@/store/newThreadStore';
import { useUIStore } from '@/store/uiStore';
import { useChatStore } from '@/store/chatStore';
import { sandboxService } from '@/services/sandboxService';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { invalidateGitState } from '@/hooks/queries/useSandboxQueries';
import { SessionPanelIcon } from '@/components/ui/icons/viewIcons';
import { activeSplitSlot, VIEW_ICONS } from '@/utils/tileHelpers';
import { traverseFileStructure, getFileName } from '@/utils/file';
import { chatMachineId } from '@/store/machineOrigin';
import { isChatOnScreen, openSideChat, sideQuestionUnavailableReason } from '@/utils/sideQuestion';
import { IS_MAC_PLATFORM } from '@/utils/platform';
import type { ViewType } from '@/types/ui.types';
import type { Chat, Model } from '@/types/chat.types';
import type { FileStructure } from '@/types/file-system.types';
import type { GitBranchesData } from '@/types/sandbox.types';

export interface ViewCommandItem {
  type: 'view';
  id: ViewType;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  shortcut: string;
  hideOnMobile?: boolean;
  requiresChat?: boolean;
  requiresSandbox?: boolean;
}

export interface ActionCommandItem {
  type: 'action';
  id: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  shortcut: string;
  hideOnMobile?: boolean;
  requiresChat?: boolean;
  requiresSandbox?: boolean;
}

export type CommandItem = ViewCommandItem | ActionCommandItem;

// Main-mode filter tabs (⌘[/⌘] cycle). Messages/Grep are content search, not Chats/Files.
export type MainFilter = 'all' | 'chats' | 'messages' | 'files' | 'grep' | 'actions';
export const MAIN_FILTERS: MainFilter[] = ['all', 'chats', 'messages', 'files', 'grep', 'actions'];

// Sub-modes replace the whole surface; main filters narrow the list or swap a panel.
export type MenuMode = MainFilter | 'branches' | 'themes';

export interface FlatFileItem {
  path: string;
  name: string;
}

// Title fuzzy-match rows; message-content search is the Messages tab.
export interface ChatRowItem {
  id: string;
  title: string;
  workspaceName?: string;
}

// One list for keyboard nav and sectioned rendering so order can't diverge.
export type MenuListItem =
  | { kind: 'chat'; chat: ChatRowItem }
  | { kind: 'channel'; channel: ChatRowItem }
  | { kind: 'file'; file: FlatFileItem }
  | { kind: 'command'; command: CommandItem };

const VIEW_COMMANDS: ViewCommandItem[] = [
  { type: 'view', id: 'agent', label: 'Agent', icon: MessagesSquare, shortcut: 'a' },
  { type: 'view', id: 'editor', label: 'Editor', icon: VIEW_ICONS.editor, shortcut: 'e' },
  { type: 'view', id: 'terminal', label: 'Terminal', icon: VIEW_ICONS.terminal, shortcut: 't' },
  { type: 'view', id: 'diff', label: 'Diff', icon: VIEW_ICONS.diff, shortcut: 'd' },
  { type: 'view', id: 'browser', label: 'Browser', icon: VIEW_ICONS.browser, shortcut: 'y' },
];

export const SIDE_CHAT_SHORTCUT = 'i';

const ACTION_COMMANDS: ActionCommandItem[] = [
  { type: 'action', id: 'new-thread', label: 'New thread', icon: MessageSquarePlus, shortcut: 'w' },
  {
    type: 'action',
    id: 'new-sub-thread',
    label: 'New sub-thread',
    icon: GitBranch,
    shortcut: 'n',
    requiresChat: true,
  },
  {
    type: 'action',
    id: 'side-chat',
    label: 'Side chat',
    icon: MessageSquareShare,
    shortcut: SIDE_CHAT_SHORTCUT,
    requiresChat: true,
  },
  {
    type: 'action',
    id: 'create-commit',
    label: 'Create commit',
    icon: GitCommitHorizontal,
    shortcut: 'c',
    requiresChat: true,
  },
  {
    type: 'action',
    id: 'create-pr',
    label: 'Create pull request',
    icon: GitPullRequest,
    shortcut: 'l',
    requiresChat: true,
  },
  {
    type: 'action',
    id: 'create-branch',
    label: 'Create branch',
    icon: GitBranch,
    shortcut: 'h',
    requiresChat: true,
  },
  {
    type: 'action',
    id: 'switch-branch',
    label: 'Switch branch',
    icon: GitBranch,
    shortcut: 'b',
    requiresSandbox: true,
  },
  {
    type: 'action',
    id: 'push-remote',
    label: 'Push to remote',
    icon: ArrowUpFromLine,
    shortcut: 'u',
    requiresSandbox: true,
  },
  {
    type: 'action',
    id: 'pull-remote',
    label: 'Pull from remote',
    icon: ArrowDownFromLine,
    shortcut: 'j',
    requiresSandbox: true,
  },
];

export const SESSION_PANEL_SHORTCUT = 'g';

const SETTING_COMMANDS: ActionCommandItem[] = [
  {
    type: 'action',
    id: 'toggle-sidebar',
    label: 'Toggle sidebar',
    icon: PanelLeftClose,
    shortcut: '.',
  },
  {
    type: 'action',
    id: 'toggle-session-panel',
    label: 'Toggle session panel',
    icon: SessionPanelIcon,
    shortcut: SESSION_PANEL_SHORTCUT,
    hideOnMobile: true,
    requiresChat: true,
  },
  // Opens the theme picker sub-mode (every theme as a list) instead of one command per
  // theme — keeps the chord space sane as themes grow.
  { type: 'action', id: 'set-theme', label: 'Set theme', icon: Palette, shortcut: 'm' },
  { type: 'action', id: 'open-settings', label: 'Settings', icon: Settings, shortcut: ',' },
];

export const ALL_COMMANDS: CommandItem[] = [
  ...ACTION_COMMANDS,
  ...SETTING_COMMANDS,
  ...VIEW_COMMANDS,
];

const PUNCTUATION_CODES: Record<string, string> = { '.': 'Period', ',': 'Comma' };

// ⌘⇧<key> chords that jump straight to a filter tab — opening the menu on it when
// closed, switching tabs when open. 'all' is covered by the ⌘⇧P toggle. Keys must
// not collide with command shortcuts above.
export const FILTER_SHORTCUTS: Record<Exclude<MainFilter, 'all'>, string> = {
  chats: 'k',
  messages: 's',
  files: 'o',
  grep: 'f',
  actions: 'x',
};

// Commands that switch the menu into a sub-mode instead of dispatching an action.
export const COMMAND_TO_MODE: Partial<Record<string, MenuMode>> = {
  'switch-branch': 'branches',
  'set-theme': 'themes',
};

const shortcutToCode = (key: string) => PUNCTUATION_CODES[key] ?? `Key${key.toUpperCase()}`;

export const SHORTCUT_MAP = new Map<string, CommandItem>(
  ALL_COMMANDS.map((cmd) => [shortcutToCode(cmd.shortcut), cmd]),
);

export const FILTER_SHORTCUT_MAP = new Map<string, MainFilter>(
  (Object.entries(FILTER_SHORTCUTS) as [MainFilter, string][]).map(([filter, key]) => [
    shortcutToCode(key),
    filter,
  ]),
);

export const flattenFiles = (files: FileStructure[]): FlatFileItem[] =>
  traverseFileStructure(files, (item) =>
    item.type === 'file' ? { path: item.path, name: getFileName(item.path) } : null,
  );

export function formatShortcut(key: string): string {
  const label = key.toUpperCase();
  return IS_MAC_PLATFORM ? `⌘⇧${label}` : `Ctrl+Shift+${label}`;
}

// The sandbox a git action targets, resolved from the active pane's chat context.
export interface GitTarget {
  sandboxId?: string;
  worktreeCwd?: string;
}

// Chat-scoped actions (sub-threads) target the pane the user last interacted with —
// in split view a split pane is a different chat. The split chat is cache-warm
// here since it's rendered in the split.
function getActiveChat(queryClient: QueryClient): Chat | null {
  const ui = useUIStore.getState();
  const slot = activeSplitSlot(ui.activeAgentTile, ui.splitChatIds);
  const splitChatId = slot ? ui.splitChatIds[slot - 1] : undefined;
  if (splitChatId) {
    // Don't fall back to the primary chat — acting on the wrong chat is worse than
    // a no-op if the split chat isn't cached yet.
    return queryClient.getQueryData<Chat>(queryKeys.chat(splitChatId)) ?? null;
  }
  return useChatStore.getState().currentChat;
}

// Git target for the global keyboard-shortcut path, which has no chat context.
export function resolveActiveGitTarget(queryClient: QueryClient): GitTarget {
  const chat = getActiveChat(queryClient);
  return { sandboxId: chat?.sandbox_id, worktreeCwd: chat?.worktree_cwd ?? undefined };
}

function executeGitRemoteCommand(
  target: GitTarget,
  fn: (
    sandboxId: string,
    cwd?: string,
  ) => Promise<{ success: boolean; output: string; error?: string }>,
  label: string,
  onSuccess?: () => void,
) {
  if (!target.sandboxId) {
    toast.error('No sandbox connected');
    return;
  }
  void fn(target.sandboxId, target.worktreeCwd)
    .then((r) => {
      if (r.success) {
        toast.success(`${label}${r.output ? `: ${r.output.slice(0, 80)}` : ''}`);
        onSuccess?.();
      } else {
        toast.error(r.error || `${label} failed`);
      }
    })
    .catch(() => toast.error(`${label} failed`));
}

export function executeCommand(
  cmd: CommandItem,
  queryClient: QueryClient,
  navigate: NavigateFunction,
  toggle: boolean,
  gitTarget: GitTarget,
) {
  const ui = useUIStore.getState();

  if (cmd.type === 'view') {
    // Toggling is scoped to the active pane (the chat the user last interacted with).
    ui.toggleView(cmd.id, toggle);
  } else if (cmd.id === 'new-thread') {
    useNewThreadStore.getState().open();
  } else if (cmd.id === 'new-sub-thread') {
    const chat = getActiveChat(queryClient);
    if (!chat || chat.parent_chat_id || chat.channel_id) {
      toast.error('Open a top-level thread first');
    } else {
      ui.setSubThreadDialogOpen(toggle ? !ui.subThreadDialogOpen : true);
    }
  } else if (cmd.id === 'side-chat') {
    const chat = getActiveChat(queryClient);
    // currentChat outlives ChatPage, so the chord on Inbox or Home would fork an off-screen chat.
    if (!chat || !isChatOnScreen(chat.id)) return;
    const models = queryClient.getQueryData<Model[]>(
      queryKeys.machine.models(chatMachineId(chat.id)),
    );
    const reason = sideQuestionUnavailableReason(
      chat,
      models?.find((model) => model.model_id === chat.last_model_id),
    );
    if (reason) toast.error(reason);
    else void openSideChat(chat);
  } else if (cmd.id === 'create-commit') {
    ui.setCreateCommitDialogOpen(toggle ? !ui.createCommitDialogOpen : true);
  } else if (cmd.id === 'create-pr') {
    ui.setCreatePRDialogOpen(toggle ? !ui.createPRDialogOpen : true);
  } else if (cmd.id === 'create-branch') {
    ui.setCreateBranchDialogOpen(toggle ? !ui.createBranchDialogOpen : true);
  } else if (cmd.id === 'push-remote') {
    const sandboxId = gitTarget.sandboxId;
    executeGitRemoteCommand(gitTarget, sandboxService.gitPush, 'Pushed to remote', () => {
      if (sandboxId) {
        void queryClient.invalidateQueries({
          queryKey: queryKeys.sandbox.gitBranchesAll(sandboxId),
        });
      }
    });
  } else if (cmd.id === 'pull-remote') {
    const sandboxId = gitTarget.sandboxId;
    executeGitRemoteCommand(gitTarget, sandboxService.gitPull, 'Pulled from remote', () => {
      if (sandboxId) {
        void Promise.all([
          queryClient.invalidateQueries({
            queryKey: queryKeys.sandbox.gitBranchesAll(sandboxId),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sandbox.filesMetadataAll(sandboxId),
          }),
          invalidateGitState(queryClient, sandboxId),
        ]);
      }
    });
  } else if (cmd.id === 'toggle-sidebar') {
    ui.setSidebarOpen(!ui.sidebarOpen);
  } else if (cmd.id === 'toggle-session-panel') {
    ui.toggleSessionPanel();
  } else if (cmd.id === 'set-theme') {
    ui.setPendingMenuMode('themes');
    ui.setCommandMenuOpen(true);
  } else if (cmd.id === 'open-settings') {
    navigate('/settings');
  } else if (cmd.id === 'switch-branch') {
    if (!gitTarget.sandboxId) {
      toast.error('No sandbox connected');
      return;
    }
    // Bail out only if we know the repo state and it's unavailable; if the cache is cold,
    // let the menu open and fall through to its loading/empty states.
    const cached = queryClient.getQueryData<GitBranchesData>(
      queryKeys.sandbox.gitBranches(gitTarget.sandboxId, gitTarget.worktreeCwd),
    );
    if (cached && (!cached.is_git_repo || cached.branches.length === 0)) {
      toast.error('No git branches available');
      return;
    }
    ui.setPendingMenuMode('branches');
    ui.setCommandMenuOpen(true);
  }
}
