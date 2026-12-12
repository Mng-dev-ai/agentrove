import { useState, useRef, useCallback, type RefObject } from 'react';
import toast from 'react-hot-toast';
import { isMobileViewport } from '@/hooks/useIsMobile';
import { useMountEffect } from '@/hooks/useMountEffect';
import type { NavigateFunction } from 'react-router-dom';
import type { Workspace } from '@/types/workspace.types';
import type { Chat } from '@/types/chat.types';
import {
  useDeleteWorkspaceMutation,
  useUpdateWorkspaceMutation,
} from '@/hooks/queries/useWorkspaceQueries';
import type { WorkspaceBadge } from '@/hooks/queries/useSidebarChatLists';
import { useNewThreadStore } from '@/store/newThreadStore';
import { useUIStore, type MenuPosition } from '@/store/uiStore';
import { useChatOrigins } from '@/store/machineOrigin';
import { mutateWithToast } from './sidebarHelpers';

interface UseSidebarWorkspaceActionsParams {
  selectedChatId: string | null;
  selectedChannelId: string | null;
  selectedChatWorkspaceId?: string | null;
  isMobile: boolean;
  navigate: NavigateFunction;
  workspaceBadgeById: Map<string, WorkspaceBadge>;
  chats: Chat[];
  scrollContainerRef: RefObject<HTMLDivElement | null>;
}

export function useSidebarWorkspaceActions({
  selectedChatId,
  selectedChannelId,
  selectedChatWorkspaceId,
  isMobile,
  navigate,
  workspaceBadgeById,
  chats,
  scrollContainerRef,
}: UseSidebarWorkspaceActionsParams) {
  const [workspaceToDelete, setWorkspaceToDelete] = useState<{
    id: string;
    machineId: string;
  } | null>(null);
  const [workspaceToRename, setWorkspaceToRename] = useState<{
    workspace: Workspace;
    machineId: string;
  } | null>(null);
  const [workspaceDropdown, setWorkspaceDropdown] = useState<{
    workspaceId: string;
    machineId: string | null;
    position: MenuPosition;
  } | null>(null);

  const workspaceDropdownRef = useRef<HTMLDivElement>(null);
  const chatOrigins = useChatOrigins();
  const deleteWorkspace = useDeleteWorkspaceMutation();
  const updateWorkspace = useUpdateWorkspaceMutation();

  useMountEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        workspaceDropdownRef.current &&
        !workspaceDropdownRef.current.contains(event.target as Node)
      ) {
        setWorkspaceDropdown(null);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  });

  const wsDropdownStateRef = useRef(workspaceDropdown);
  wsDropdownStateRef.current = workspaceDropdown;

  useMountEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    const handleScroll = () => {
      if (wsDropdownStateRef.current) setWorkspaceDropdown(null);
    };

    scrollContainer.addEventListener('scroll', handleScroll, { passive: true });
    return () => scrollContainer.removeEventListener('scroll', handleScroll);
  });

  const handleNewWorkspaceThread = useCallback(
    (workspaceId: string, machineId: string) => {
      // The modal switches to the owning machine and preselects this workspace.
      useNewThreadStore.getState().open({ workspaceId, machineId });
      if (isMobile) {
        useUIStore.getState().setSidebarOpen(false);
      }
    },
    [isMobile],
  );

  const openWorkspaceMenu = useCallback(
    (workspaceId: string, position: MenuPosition) => {
      const routedMachineId = chats
        .filter((chat) => chat.workspace_id === workspaceId)
        .map((chat) => chatOrigins.get(chat.id))
        .find((id) => id !== undefined);
      const machineId = workspaceBadgeById.get(workspaceId)?.machineId ?? routedMachineId ?? null;
      setWorkspaceDropdown({ workspaceId, machineId, position });
    },
    [workspaceBadgeById, chats, chatOrigins],
  );

  const handleRenameWorkspace = useCallback((workspace: Workspace, machineId: string) => {
    setWorkspaceToRename({ workspace, machineId });
    setWorkspaceDropdown(null);
  }, []);

  const handleSaveWorkspaceRename = useCallback(
    async (newName: string) => {
      if (!workspaceToRename) return;
      const { workspace, machineId } = workspaceToRename;
      await updateWorkspace.mutateAsync({
        machineId,
        workspaceId: workspace.id,
        data: { name: newName },
      });
      toast.success('Workspace renamed');
      setWorkspaceToRename(null);
    },
    [workspaceToRename, updateWorkspace],
  );

  const handleDeleteWorkspace = useCallback((workspaceId: string, machineId: string) => {
    setWorkspaceToDelete({ id: workspaceId, machineId });
    setWorkspaceDropdown(null);
  }, []);

  const confirmDeleteWorkspace = useCallback(async () => {
    if (!workspaceToDelete) return;
    const { id, machineId } = workspaceToDelete;
    try {
      await mutateWithToast(
        () => deleteWorkspace.mutateAsync({ machineId, workspaceId: id }),
        'Workspace deleted',
        'Failed to delete workspace',
      );
      if ((selectedChatId || selectedChannelId) && selectedChatWorkspaceId === id) {
        navigate('/');
        if (isMobileViewport()) useUIStore.getState().setSidebarOpen(false);
      }
    } catch {
      // toast already shown by mutateWithToast
    } finally {
      setWorkspaceToDelete(null);
    }
  }, [
    workspaceToDelete,
    deleteWorkspace,
    selectedChatId,
    selectedChannelId,
    selectedChatWorkspaceId,
    navigate,
  ]);

  return {
    workspaceDropdown,
    setWorkspaceDropdown,
    workspaceDropdownRef,
    workspaceToDelete,
    setWorkspaceToDelete,
    workspaceToRename,
    setWorkspaceToRename,
    updateWorkspace,
    handleNewWorkspaceThread,
    openWorkspaceMenu,
    handleRenameWorkspace,
    handleSaveWorkspaceRename,
    handleDeleteWorkspace,
    confirmDeleteWorkspace,
  };
}

export type SidebarWorkspaceActions = ReturnType<typeof useSidebarWorkspaceActions>;
