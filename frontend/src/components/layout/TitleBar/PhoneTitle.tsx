import { useMatch } from 'react-router-dom';
import { ChevronLeft } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { ChannelHeader } from '@/components/channels/ChannelHeader';
import { ChatMenuTrigger, ChatStatus } from '@/components/layout/PaneHeader/PaneHeader';
import { useChannelQuery } from '@/hooks/queries/useChannelQueries';
import {
  useChatQuery,
  useInfiniteMessagesQuery,
  useIsCopyUnconfirmed,
} from '@/hooks/queries/useChatQueries';
import { useUIStore } from '@/store/uiStore';
import { stripMarkdownTitle } from '@/utils/format';
import { isMobileApp } from '@/utils/platform';
import { agentTileFor, paintedLayout, tileChatId, tileIdToViewType } from '@/utils/tileHelpers';
import channelStyles from '@/components/channels/ChannelHeader.module.scss';
import styles from './TitleBar.module.scss';

export function PhoneTitle() {
  const routedChatId = useMatch('/chat/:chatId')?.params.chatId;
  const channelId = useMatch('/channels/:channelId')?.params.channelId;
  const tile = useUIStore((s) => paintedLayout(s.visibleLayout, s.focusedTile, true)[0]?.[0]);
  const panelOpen = useUIStore((s) => s.mobileSessionPanelOpen);
  const chatId = useUIStore((s) => tile && tileChatId(tile, s.splitChatIds, routedChatId));
  const { data: chat, isFetching: isChatFetching } = useChatQuery(chatId);
  const messagesQuery = useInfiniteMessagesQuery(isMobileApp() ? chatId : undefined);
  const isUnconfirmed = useIsCopyUnconfirmed(
    chatId,
    !!messagesQuery.data && messagesQuery.dataUpdatedAt === 0,
    chat,
  );
  const isUpdating = isUnconfirmed && (messagesQuery.isFetching || isChatFetching);
  const channel = useChannelQuery(channelId).data;
  const title = channel ? `#${channel.name}` : chat && stripMarkdownTitle(chat.title);
  const view = tile && tileIdToViewType(tile);

  if (tile && view && view !== 'agent' && !panelOpen) {
    return (
      <Button
        type="button"
        variant="unstyled"
        className={styles.back}
        onClick={() => useUIStore.getState().toggleView(view, true, agentTileFor(tile))}
        aria-label="Back to conversation"
      >
        <ChevronLeft className={styles['back-icon']} />
        <span className={channelStyles.title}>{title}</span>
      </Button>
    );
  }
  if (channelId) return <ChannelHeader />;
  if (!chatId || (!chat && !isUpdating)) return null;
  return (
    <div className={channelStyles.header}>
      <ChatStatus chatId={chatId} />
      <span className={channelStyles.title}>{isUpdating ? 'Updating…' : title}</span>
      <ChatMenuTrigger chatId={chatId} />
    </div>
  );
}
