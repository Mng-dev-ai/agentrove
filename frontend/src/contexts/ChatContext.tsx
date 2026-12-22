import { type ReactNode, useMemo } from 'react';
import type { FileStructure } from '@/types/file-system.types';
import type { Persona } from '@/types/user.types';
import type { SlashCommand } from '@/types/ui.types';
import type { AgentKind } from '@/types/chat.types';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { useAuthStore } from '@/store/authStore';
import { useWorkspacesQuery } from '@/hooks/queries/useWorkspaceQueries';
import { ChatContext } from './ChatContextDefinition';
import { EMPTY_BUILTIN_COMMANDS } from '@/config/constants';
import type { Workspace } from '@/types/workspace.types';

const EMPTY_FILES: FileStructure[] = [];
const EMPTY_PERSONAS: Persona[] = [];
const EMPTY_WORKSPACES: Workspace[] = [];

interface ChatProviderProps {
  chatId?: string;
  sandboxId?: string;
  worktreeCwd?: string;
  parentChatId?: string;
  fileStructure?: FileStructure[] | null;
  builtinSlashCommands?: Record<AgentKind, SlashCommand[]> | null;
  personas?: Persona[] | null;
  children: ReactNode;
}

export function ChatProvider({
  chatId,
  sandboxId,
  worktreeCwd,
  parentChatId,
  fileStructure,
  builtinSlashCommands,
  personas,
  children,
}: ChatProviderProps) {
  const resolvedFileStructure = fileStructure ?? EMPTY_FILES;
  const resolvedBuiltinSlashCommands = builtinSlashCommands ?? EMPTY_BUILTIN_COMMANDS;
  const resolvedPersonas = personas ?? EMPTY_PERSONAS;
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const launchSettled = useLaunchSettled();
  const { data: workspacesData } = useWorkspacesQuery({
    machineId: useChatMachineId(chatId),
    enabled: isAuthenticated && launchSettled,
  });
  const workspaces = workspacesData ?? EMPTY_WORKSPACES;
  const workspacesLoaded = workspacesData !== undefined;

  const value = useMemo(
    () => ({
      chatId,
      sandboxId,
      worktreeCwd,
      parentChatId,
      fileStructure: resolvedFileStructure,
      workspaces,
      workspacesLoaded,
      builtinSlashCommands: resolvedBuiltinSlashCommands,
      personas: resolvedPersonas,
    }),
    [
      chatId,
      sandboxId,
      worktreeCwd,
      parentChatId,
      resolvedFileStructure,
      workspaces,
      workspacesLoaded,
      resolvedBuiltinSlashCommands,
      resolvedPersonas,
    ],
  );

  return <ChatContext.Provider value={value}>{children}</ChatContext.Provider>;
}
