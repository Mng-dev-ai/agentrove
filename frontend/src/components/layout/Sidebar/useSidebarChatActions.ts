import { useState, useRef, useEffect, useCallback, type RefObject } from 'react';
import { isMobileViewport } from '@/hooks/useIsMobile';
import { useMountEffect } from '@/hooks/useMountEffect';
import type { NavigateFunction } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import type { Chat } from '@/types/chat.types';
import {
  prefetchChatOpen,
  useArchiveChatMutation,
  useDeleteChatMutation,
  useForkChatMutation,
  useGenerateChatTitleMutation,
  useUpdateChatMutation,
  usePinChatMutation,
  usePromoteChatMutation,
} from '@/hooks/queries/useChatQueries';
import { useToggleSet } from '@/hooks/useToggleSet';
import { useUIStore } from '@/store/uiStore';
import { MAX_CHAT_PANES } from '@/types/ui.types';
import { useChatStore } from '@/store/chatStore';
import { mutateWithToast, calculateDropdownPosition } from './sidebarHelpers';

interface UseSidebarChatActionsParams {
  selectedChatId: string | null;
  selectedChatParentId?: string | null;
  isMobile: boolean;
  navigate: NavigateFunction;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onChatSelect: (chatId: string) => void;
}

export function useSidebarChatActions({
  selectedChatId,
  selectedChatParentId,
  isMobile,
  navigate,
  scrollContainerRef,
  onChatSelect,
}: UseSidebarChatActionsParams) {
  const queryClient = useQueryClient();
  const [hoveredChatId, setHoveredChatId] = useState<string | null>(null);
  const [chatToDelete, setChatToDelete] = useState<string | null>(null);
  const [chatToRename, setChatToRename] = useState<Chat | null>(null);
  const dropdown = useUIStore((state) => state.chatMenu);
  const setDropdown = useUIStore((state) => state.setChatMenu);
  // Tracks which parent chats have their sub-threads expanded — collapsed by default to keep the sidebar compact
  const [expandedSubThreads, toggleSubThreadExpand, setExpandedSubThreads] = useToggleSet<string>();

  const dropdownRef = useRef<HTMLDivElement>(null);
  const deleteChat = useDeleteChatMutation();
  const updateChat = useUpdateChatMutation();
  const generateChatTitle = useGenerateChatTitleMutation();
  const pinChat = usePinChatMutation();
  const archiveChat = useArchiveChatMutation();
  const forkChat = useForkChatMutation();
  const promoteChat = usePromoteChatMutation();
  const splitChatIds = useUIStore((state) => state.splitChatIds);

  // Auto-expand parent when navigating to a sub-thread from outside the sidebar
  useEffect(() => {
    if (!selectedChatParentId) return;
    setExpandedSubThreads((prev) => {
      if (prev.has(selectedChatParentId)) return prev;
      const next = new Set(prev);
      next.add(selectedChatParentId);
      return next;
    });
  }, [selectedChatParentId, setExpandedSubThreads]);

  useMountEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Element;
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(target) &&
        !target.closest('[data-chat-menu-trigger]')
      ) {
        setDropdown(null);
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      setDropdown(null);
    };
  });

  useMountEffect(() => {
    const scrollContainer = scrollContainerRef.current;
    if (!scrollContainer) return;

    const handleScroll = () => {
      if (useUIStore.getState().chatMenu?.source === 'sidebar') setDropdown(null);
    };

    scrollContainer.addEventListener('scroll', handleScroll, { passive: true });
    return () => scrollContainer.removeEventListener('scroll', handleScroll);
  });

  // Clears any open dropdown when collapsing sub-threads, since the dropdown
  // target (a sub-thread or linked channel) may become hidden
  const handleToggleSubThreads = useCallback(
    (chatId: string) => {
      toggleSubThreadExpand(chatId);
      const ui = useUIStore.getState();
      if (ui.chatMenu?.source === 'sidebar') setDropdown(null);
      if (ui.channelMenu?.source === 'sidebar') ui.setChannelMenu(null);
    },
    [toggleSubThreadExpand, setDropdown],
  );

  const handleChatSelect = useCallback(
    (chatId: string) => {
      void prefetchChatOpen(queryClient, chatId);
      onChatSelect(chatId);
      setHoveredChatId(null);
      if (isMobile) {
        useUIStore.getState().setSidebarOpen(false);
      }
    },
    [queryClient, onChatSelect, isMobile],
  );

  const showSplitAffordance = !isMobile && selectedChatId != null;
  const canOpenChatInSplit = useCallback(
    (chatId: string) =>
      showSplitAffordance &&
      chatId !== selectedChatId &&
      (splitChatIds.includes(chatId) || splitChatIds.length < MAX_CHAT_PANES - 1),
    [selectedChatId, showSplitAffordance, splitChatIds],
  );

  const handleOpenInSplit = useCallback(
    (chatId: string) => {
      if (!canOpenChatInSplit(chatId)) {
        onChatSelect(chatId);
        return;
      }
      useUIStore.getState().openChatInSplit(chatId);
      setHoveredChatId(null);
    },
    [canOpenChatInSplit, onChatSelect],
  );

  const handleDropdownOpenInSplit = useCallback(
    (chatId: string) => {
      handleOpenInSplit(chatId);
      setDropdown(null);
    },
    [handleOpenInSplit, setDropdown],
  );
  const dropdownShowSplit =
    showSplitAffordance && dropdown?.source === 'sidebar' && dropdown.chat.id !== selectedChatId;
  const dropdownCanSplit = !!dropdown?.chat.id && canOpenChatInSplit(dropdown.chat.id);

  const handleDeleteChat = useCallback(
    (chatId: string) => {
      setChatToDelete(chatId);
      setDropdown(null);
    },
    [setDropdown],
  );

  const handleChatMouseEnter = useCallback((chatId: string) => {
    setHoveredChatId(chatId);
  }, []);

  const handleChatMouseLeave = useCallback(() => {
    setHoveredChatId(null);
  }, []);

  const confirmDeleteChat = useCallback(async () => {
    if (!chatToDelete) return;
    try {
      await mutateWithToast(
        () => deleteChat.mutateAsync(chatToDelete),
        'Chat deleted successfully',
        'Failed to delete chat',
      );
      const uiState = useUIStore.getState();
      if (chatToDelete === selectedChatId) {
        uiState.closeSplitChat();
      } else if (uiState.splitChatIds.includes(chatToDelete)) {
        uiState.closeSplitChat(chatToDelete);
      }
      if (chatToDelete === selectedChatId || chatToDelete === selectedChatParentId) {
        navigate('/');
        if (isMobileViewport()) uiState.setSidebarOpen(false);
      }
      // Release any pending File blobs held for this chat.
      useChatStore.getState().clearAttachedFilesForChat(chatToDelete);
    } catch {
      // toast already shown by mutateWithToast
    } finally {
      setChatToDelete(null);
    }
  }, [chatToDelete, deleteChat, selectedChatId, selectedChatParentId, navigate]);

  const handleDropdownClick = useCallback((e: React.MouseEvent<HTMLButtonElement>, chat: Chat) => {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();

    setHoveredChatId(null);

    useUIStore.getState().toggleChatMenu({
      chat,
      position: calculateDropdownPosition(rect),
      source: 'sidebar',
    });
  }, []);

  const handleRenameClick = useCallback(
    (chat: Chat) => {
      setChatToRename(chat);
      setDropdown(null);
    },
    [setDropdown],
  );

  const handleSaveRename = useCallback(
    async (newTitle: string) => {
      if (!chatToRename) return;
      await updateChat.mutateAsync({ chatId: chatToRename.id, updateData: { title: newTitle } });
      toast.success('Chat renamed successfully');
      setChatToRename(null);
    },
    [chatToRename, updateChat],
  );

  const handleGenerateChatTitle = useCallback(async () => {
    if (!chatToRename) return '';
    try {
      return await generateChatTitle.mutateAsync(chatToRename.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to generate title');
      return '';
    }
  }, [chatToRename, generateChatTitle]);

  const handleTogglePin = useCallback(
    async (chat: Chat) => {
      setDropdown(null);
      const isPinned = !!chat.pinned_at;
      try {
        await mutateWithToast(
          () => pinChat.mutateAsync({ chatId: chat.id, pinned: !isPinned }),
          isPinned ? 'Chat unpinned' : 'Chat pinned',
          'Failed to update pin status',
        );
      } catch {
        // toast already shown by mutateWithToast
      }
    },
    [pinChat, setDropdown],
  );

  const handleToggleArchive = useCallback(
    async (chat: Chat) => {
      setDropdown(null);
      const isArchived = !!chat.archived_at;
      try {
        await mutateWithToast(
          () => archiveChat.mutateAsync({ chatId: chat.id, archived: !isArchived }),
          isArchived ? 'Chat unarchived' : 'Chat archived',
          'Failed to archive chat',
        );
      } catch {
        // toast already shown by mutateWithToast
      }
    },
    [archiveChat, setDropdown],
  );

  const handleForkChat = useCallback(
    async (chat: Chat) => {
      setDropdown(null);
      try {
        const fork = await forkChat.mutateAsync(chat.id);
        navigate(`/chat/${fork.id}`);
        if (isMobileViewport()) useUIStore.getState().setSidebarOpen(false);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : 'Failed to fork chat');
      }
    },
    [forkChat, navigate, setDropdown],
  );

  const handleConvertToThread = useCallback(
    async (chat: Chat) => {
      setDropdown(null);
      try {
        await mutateWithToast(
          () => promoteChat.mutateAsync(chat),
          'Converted to thread',
          'Failed to convert to thread',
        );
      } catch {
        // toast already shown by mutateWithToast
      }
    },
    [promoteChat, setDropdown],
  );

  return {
    hoveredChatId,
    dropdown,
    setDropdown,
    dropdownRef,
    expandedSubThreads,
    chatToDelete,
    setChatToDelete,
    chatToRename,
    setChatToRename,
    showSplitAffordance,
    canOpenChatInSplit,
    dropdownShowSplit,
    dropdownCanSplit,
    updateChat,
    generateChatTitle,
    handleToggleSubThreads,
    handleChatSelect,
    handleOpenInSplit,
    handleDropdownOpenInSplit,
    handleDeleteChat,
    handleChatMouseEnter,
    handleChatMouseLeave,
    confirmDeleteChat,
    handleDropdownClick,
    handleRenameClick,
    handleSaveRename,
    handleGenerateChatTitle,
    handleTogglePin,
    handleToggleArchive,
    handleForkChat,
    forkPending: forkChat.isPending,
    handleConvertToThread,
    convertPending: promoteChat.isPending,
  };
}

export type SidebarChatActions = ReturnType<typeof useSidebarChatActions>;
