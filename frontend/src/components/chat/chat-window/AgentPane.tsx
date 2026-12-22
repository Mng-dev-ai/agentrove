import { memo, useMemo } from 'react';
import { X } from 'lucide-react';
import { Chat as ChatComponent } from '@/components/chat/chat-window/Chat';
import { ChatSessionOrchestrator } from '@/components/chat/chat-window/ChatSessionOrchestrator';
import { ChatProvider } from '@/contexts/ChatContext';
import { useChatData } from '@/hooks/useChatData';
import { useSandboxFiles } from '@/hooks/useSandboxFiles';
import { useWorkspaceResourcesQuery } from '@/hooks/queries/useWorkspaceQueries';
import { useSettingsForChatQuery } from '@/hooks/queries/useSettingsQueries';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { PaneSessionPanel } from '@/components/chat/session-panel/PaneSessionPanel';
import { useIsMobile } from '@/hooks/useIsMobile';
import { useLoadsPanelDataAtLaunch } from '@/hooks/useLoadsPanelDataAtLaunch';
import { closeSplitChatPane } from '@/utils/sideQuestion';
import { Button } from '@/components/ui/primitives/Button/Button';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import type { AgentTileId } from '@/types/ui.types';
import styles from './AgentPane.module.scss';

interface AgentPaneProps {
  chatId: string;
  agentTile: AgentTileId;
}

// Own messages query + SSE via ChatSessionOrchestrator; demux by envelope.chatId for split panes.
export const AgentPane = memo(function AgentPane({ chatId, agentTile }: AgentPaneProps) {
  const { currentChat, fetchedMessages, hasFetchedMessages, messagesQuery } = useChatData(chatId);
  const isMobile = useIsMobile();
  const launchSettled = useLaunchSettled();
  const loadsPanelData = useLoadsPanelDataAtLaunch() && launchSettled;
  const { fileStructure } = useSandboxFiles(currentChat, chatId, loadsPanelData);
  const { data: workspaceResources } = useWorkspaceResourcesQuery(
    useChatMachineId(chatId),
    currentChat?.workspace_id,
    loadsPanelData,
  );
  // Personas come from the instance that owns the chat (local or cloud VPS).
  const { data: settings } = useSettingsForChatQuery(chatId, launchSettled);
  const closeButton = useMemo(
    () =>
      isMobile && (
        <FloatingTooltip content="Close split">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={styles['close-button']}
            onClick={() => closeSplitChatPane(chatId)}
            aria-label="Close split"
          >
            <X className={styles['close-icon']} />
          </Button>
        </FloatingTooltip>
      ),
    [chatId, isMobile],
  );

  return (
    <ChatProvider
      chatId={chatId}
      sandboxId={currentChat?.sandbox_id}
      worktreeCwd={currentChat?.worktree_cwd ?? undefined}
      parentChatId={currentChat?.parent_chat_id ?? undefined}
      fileStructure={fileStructure}
      builtinSlashCommands={workspaceResources?.builtin_slash_commands}
      personas={settings?.personas}
    >
      <ChatSessionOrchestrator
        chatId={chatId}
        currentChat={currentChat}
        fetchedMessages={fetchedMessages}
        hasFetchedMessages={hasFetchedMessages}
        messagesQuery={messagesQuery}
        useRouteInitialPrompt={false}
      >
        <ChatComponent corner={closeButton} />
        <PaneSessionPanel agentTile={agentTile} chat={currentChat} />
      </ChatSessionOrchestrator>
    </ChatProvider>
  );
});
