import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const PERMISSION_MODES = [
  'accept-edits',
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'agent',
  'autopilot',
  'auto',
  'always-approve',
  'read-only',
  'full-access',
  'build',
] as const;

const DEFAULT_KEY = '__default__';
export const DEFAULT_PERMISSION_MODE: PermissionMode = 'bypassPermissions';
export const DEFAULT_THINKING_MODE: string = 'high';
export const DEFAULT_WORKTREE = false;
export const DEFAULT_FAST_MODE = false;
export const DEFAULT_PERSONA = 'Default';

type PermissionMode = (typeof PERMISSION_MODES)[number];

// Antigravity 1.5.29 renamed its modes; version 0 stored the old names.
const RENAMED_PERMISSION_MODES: Record<string, PermissionMode> = {
  yolo: 'bypassPermissions',
  auto_edit: 'accept-edits',
};

export function migrateChatSettingsState(persisted: unknown, version: number): unknown {
  if (version !== 0 || !persisted || typeof persisted !== 'object') return persisted;
  const stored = persisted as { permissionModeByChat?: Record<string, string> };
  if (!stored.permissionModeByChat) return persisted;
  return {
    ...stored,
    permissionModeByChat: Object.fromEntries(
      Object.entries(stored.permissionModeByChat).map(([chatId, mode]) => [
        chatId,
        RENAMED_PERMISSION_MODES[mode] ?? mode,
      ]),
    ),
  };
}

function withoutChats<T>(
  byChat: Record<string, T>,
  isForgotten: (chatId: string) => boolean,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(byChat).filter(([key]) => key === DEFAULT_KEY || !isForgotten(key)),
  );
}

interface ChatSettingsState {
  permissionModeByChat: Record<string, PermissionMode>;
  thinkingModeByChat: Record<string, string>;
  worktreeByChat: Record<string, boolean>;
  // Base branch a new worktree is cut from; undefined = follow the current branch.
  worktreeBaseBranchByChat: Record<string, string | undefined>;
  // Codex-only 1.5x tier; other agents ignore it.
  fastModeByChat: Record<string, boolean>;
  // The New thread modal's run location; null follows the default machine.
  targetMachineId: string | null;
  personaByChat: Record<string, string>;
  setPermissionMode: (chatId: string, mode: PermissionMode) => void;
  setThinkingMode: (chatId: string, mode: string) => void;
  setWorktree: (chatId: string, enabled: boolean) => void;
  setWorktreeBaseBranch: (chatId: string, branch: string | undefined) => void;
  setFastMode: (chatId: string, enabled: boolean) => void;
  setTargetMachine: (machineId: string) => void;
  setPersona: (chatId: string, name: string) => void;
  initChatFromDefaults: (chatId: string) => void;
  cleanupChats: (isForgotten: (chatId: string) => boolean) => void;
}

export const useChatSettingsStore = create<ChatSettingsState>()(
  persist(
    (set, get) => ({
      permissionModeByChat: {},
      thinkingModeByChat: {},
      worktreeByChat: {},
      worktreeBaseBranchByChat: {},
      fastModeByChat: {},
      targetMachineId: null,
      personaByChat: {},
      setPermissionMode: (chatId, mode) =>
        set((state) => ({
          permissionModeByChat: {
            ...state.permissionModeByChat,
            [chatId]: mode,
          },
        })),
      setThinkingMode: (chatId, mode) =>
        set((state) => ({
          thinkingModeByChat: { ...state.thinkingModeByChat, [chatId]: mode },
        })),
      setWorktree: (chatId, enabled) =>
        set((state) => ({
          worktreeByChat: { ...state.worktreeByChat, [chatId]: enabled },
        })),
      setWorktreeBaseBranch: (chatId, branch) =>
        set((state) => {
          // Delete rather than store `undefined` so persist/rehydrate round-trips to
          // the same shape — one representation of "no base" (absent key).
          const next = { ...state.worktreeBaseBranchByChat };
          if (branch === undefined) {
            delete next[chatId];
          } else {
            next[chatId] = branch;
          }
          return { worktreeBaseBranchByChat: next };
        }),
      setFastMode: (chatId, enabled) =>
        set((state) => ({
          fastModeByChat: { ...state.fastModeByChat, [chatId]: enabled },
        })),
      setTargetMachine: (machineId) =>
        set((state) => {
          if (machineId === state.targetMachineId) return {};
          // A machine switch swaps the active workspace without a workspace-change
          // event, so the workspace-scoped default base must reset here too.
          const next = { ...state.worktreeBaseBranchByChat };
          delete next[DEFAULT_KEY];
          return { targetMachineId: machineId, worktreeBaseBranchByChat: next };
        }),
      setPersona: (chatId, name) =>
        set((state) => ({
          personaByChat: { ...state.personaByChat, [chatId]: name },
        })),
      // Seed a new chat from __default__ toolbar settings.
      initChatFromDefaults: (chatId) => {
        const state = get();
        const permission = state.permissionModeByChat[DEFAULT_KEY];
        const thinking = state.thinkingModeByChat[DEFAULT_KEY];
        const worktree = state.worktreeByChat[DEFAULT_KEY];
        const baseBranch = state.worktreeBaseBranchByChat[DEFAULT_KEY];
        const fastMode = state.fastModeByChat[DEFAULT_KEY];
        const persona = state.personaByChat[DEFAULT_KEY];
        const updates: Partial<
          Pick<
            ChatSettingsState,
            | 'permissionModeByChat'
            | 'thinkingModeByChat'
            | 'worktreeByChat'
            | 'worktreeBaseBranchByChat'
            | 'fastModeByChat'
            | 'personaByChat'
          >
        > = {};
        if (permission !== undefined) {
          updates.permissionModeByChat = {
            ...state.permissionModeByChat,
            [chatId]: permission,
          };
        }
        if (thinking !== undefined) {
          updates.thinkingModeByChat = { ...state.thinkingModeByChat, [chatId]: thinking };
        }
        if (worktree !== undefined) {
          updates.worktreeByChat = { ...state.worktreeByChat, [chatId]: worktree };
        }
        if (baseBranch !== undefined) {
          updates.worktreeBaseBranchByChat = {
            ...state.worktreeBaseBranchByChat,
            [chatId]: baseBranch,
          };
        }
        if (fastMode !== undefined) {
          updates.fastModeByChat = { ...state.fastModeByChat, [chatId]: fastMode };
        }
        if (persona !== undefined) {
          updates.personaByChat = { ...state.personaByChat, [chatId]: persona };
        }
        if (Object.keys(updates).length > 0) set(updates);
      },
      cleanupChats: (isForgotten) =>
        set((state) => ({
          permissionModeByChat: withoutChats(state.permissionModeByChat, isForgotten),
          thinkingModeByChat: withoutChats(state.thinkingModeByChat, isForgotten),
          worktreeByChat: withoutChats(state.worktreeByChat, isForgotten),
          worktreeBaseBranchByChat: withoutChats(state.worktreeBaseBranchByChat, isForgotten),
          fastModeByChat: withoutChats(state.fastModeByChat, isForgotten),
          personaByChat: withoutChats(state.personaByChat, isForgotten),
        })),
    }),
    { name: 'chat-settings-storage', version: 1, migrate: migrateChatSettingsState },
  ),
);

export { DEFAULT_KEY as DEFAULT_CHAT_SETTINGS_KEY };
export type { PermissionMode };
