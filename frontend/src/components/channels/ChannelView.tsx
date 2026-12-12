import { memo, useCallback, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useShallow } from 'zustand/react/shallow';
import { MarkDown } from '@/components/ui/markdown/MarkDown';
import { Tooltip } from '@/components/ui/Tooltip/Tooltip';
import { ProviderIcon } from '@/components/ui/icons/ProviderIcon';
import {
  ConversationColumn,
  ConversationLayout,
  ConversationOlderPages,
  ConversationScroller,
} from '@/components/chat/chat-window/ConversationLayout';
import { ChatSelectionActions } from '@/components/chat/chat-window/ChatSelectionActions';
import { ChatQueueBanner } from '@/components/chat/chat-window/ChatQueueBanner';
import { ChatSkeleton } from '@/components/chat/chat-window/ChatSkeleton';
import { FindInChat } from '@/components/chat/chat-window/FindInChat';
import { MessageTrail, type TrailMessage } from '@/components/chat/chat-window/MessageTrail';
import { InlinePermission } from '@/components/chat/chat-window/ChatInlinePermission';
import elicitationStyles from '@/components/chat/chat-window/ChatInlineElicitation.module.scss';
import { ElicitationInline } from '@/components/chat/tools/ElicitationInline';
import { StatusIndicator } from '@/components/chat/chat-window/StatusTypewriter';
import { useChatScroll } from '@/components/chat/chat-window/useChatScroll';
import {
  AgentActions,
  MessageRow,
  MessageText,
  UserActions,
  UserBubble,
} from '@/components/chat/message-bubble/Message';
import { MessageActions } from '@/components/chat/message-bubble/MessageActions';
import { MessageAttachments } from '@/components/chat/message-bubble/MessageAttachments';
import { MessageRenderer } from '@/components/chat/message-bubble/MessageRenderer';
import { ToolPlaceholder } from '@/components/chat/message-bubble/SegmentView';
import { WorkedRollup } from '@/components/chat/message-bubble/WorkedRollup';
import { useChannelMessageActivityQuery } from '@/hooks/queries/useChannelQueries';
import { useModelMap } from '@/hooks/queries/useModelQueries';
import { useChannelLive } from '@/hooks/useChannelLive';
import { useChannelTurnStore, type MemberTurn } from '@/store/channelTurnStore';
import { useClipboard } from '@/hooks/useClipboard';
import { useSmoothText } from '@/hooks/useSmoothText';
import { useMountEffect } from '@/hooks/useMountEffect';
import { elicitationService } from '@/services/elicitationService';
import { permissionService } from '@/services/permissionService';
import {
  EMPTY_MESSAGES,
  EMPTY_PERMISSIONS,
  useChannelActivity,
  useChannelStore,
} from '@/store/channelStore';
import {
  EMPTY_QUEUE,
  sendChannelQueuedMessageNow,
  useChannelQueueStore,
} from '@/store/messageQueueStore';
import { useChatMachineId } from '@/store/machineOrigin';
import { useMachineName, useMachineStatus } from '@/store/machineStore';
import {
  resolveAgentKind,
  type AgentKind,
  type ElicitationAction,
  type ElicitationContent,
} from '@/types/chat.types';
import { formatFullTimestamp, formatRelativeTime } from '@/utils/date';
import { executePermissionResponse } from '@/utils/permissionResponse';
import type {
  Channel,
  ChannelElicitationRequest,
  ChannelMember,
  ChannelMessage,
  ChannelPermissionRequest,
} from '@/types/channel.types';
import { ChatCopiedMessageProvider } from '@/contexts/ChatCopiedMessageContext';
import { SetChatInputMessageContext } from '@/contexts/ChatInputMessageContextDefinition';
import { ChannelComposer } from './ChannelComposer';
import { channelMentionHandles } from './memberDraft';
import { memberTurnTrace } from './memberTurn';
import styles from './ChannelView.module.scss';

const EMPTY_ELICITATIONS: ChannelElicitationRequest[] = [];
const GROUP_WINDOW_MS = 5 * 60 * 1000;

function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

interface ChannelMessageActivityProps {
  channelId: string;
  messageId: string;
  agentKind: AgentKind;
  rollUp?: boolean;
  durationMs?: number | null;
  mentions: ReadonlySet<string>;
}

function ChannelMessageActivity({
  channelId,
  messageId,
  agentKind,
  rollUp,
  durationMs,
  mentions,
}: ChannelMessageActivityProps) {
  const { data, isPending, isError } = useChannelMessageActivityQuery(channelId, messageId);
  const events = useMemo(() => data && memberTurnTrace(data.content_render.events), [data]);

  if (isError) return <p className={styles['activity-unavailable']}>Activity unavailable</p>;
  if (isPending || !events) return <ToolPlaceholder />;
  return (
    <MessageRenderer
      events={events}
      chatId={data.chat_id}
      agentKind={agentKind}
      rollUp={rollUp}
      durationMs={durationMs}
      mentions={mentions}
    />
  );
}

type AgentChannelItem =
  | { message: ChannelMessage; turn: MemberTurn | undefined }
  | { message: undefined; turn: MemberTurn };

type AgentChannelMessageProps = AgentChannelItem & {
  member: ChannelMember | undefined;
  chatId: string;
  isLatest: boolean;
  isGrouped: boolean;
  mentionHandles: ReadonlySet<string>;
};

const AgentChannelMessage = memo(function AgentChannelMessage({
  message,
  turn,
  member,
  chatId,
  isLatest,
  isGrouped,
  mentionHandles,
}: AgentChannelMessageProps) {
  const isStreaming = message?.status === 'streaming';
  const isInterrupted = message?.status === 'cancelled';
  const modelMap = useModelMap({ machineId: useChatMachineId(chatId) });
  const agentKind = resolveAgentKind(modelMap, member?.model_id);
  const [content, isRevealing] = useSmoothText(message?.content ?? '', isStreaming, true);
  const isLive =
    isStreaming && turn !== undefined && !turn.terminal && message.content.trim() !== '';
  const trace = useMemo(
    () => turn && (isLive ? turn.events : memberTurnTrace(turn.events)),
    [turn, isLive],
  );
  const createdAt = message ? message.created_at : new Date(turn.startedAt).toISOString();

  return (
    <MessageRow isLatest={isLatest}>
      {(!isGrouped || isInterrupted) && (
        <div className={styles.author}>
          <ProviderIcon agentKind={agentKind} className={styles['author-icon']} />
          <span className={styles['author-name']}>{member?.display_name ?? 'agent'}</span>
          <Tooltip content={formatFullTimestamp(createdAt)} position="bottom">
            <span className={styles['author-meta']}>{formatRelativeTime(createdAt)}</span>
          </Tooltip>
          {isInterrupted && (
            <>
              <span className={styles['author-meta']}>·</span>
              <span className={styles.interrupted}>Interrupted</span>
            </>
          )}
        </div>
      )}
      {trace ? (
        <MessageRenderer
          events={trace}
          chatId={turn?.chatId}
          agentKind={agentKind}
          isStreaming={!turn?.terminal}
          mentions={mentionHandles}
        />
      ) : (
        message &&
        !isStreaming &&
        (message.has_render_ui ? (
          <ChannelMessageActivity
            channelId={message.channel_id}
            messageId={message.id}
            agentKind={agentKind}
            rollUp
            durationMs={message.duration_ms}
            mentions={mentionHandles}
          />
        ) : (
          (message.tool_call_count > 0 || message.has_thinking) && (
            <WorkedRollup durationMs={message.duration_ms}>
              <ChannelMessageActivity
                channelId={message.channel_id}
                messageId={message.id}
                agentKind={agentKind}
                mentions={mentionHandles}
              />
            </WorkedRollup>
          )
        ))
      )}
      {message && (
        <>
          {!isLive && (
            <MessageText>
              <MarkDown
                content={content}
                streaming={isRevealing}
                mentions={mentionHandles}
                prose
                filePaths
              />
            </MessageText>
          )}
          <MessageAttachments
            attachments={message.attachments}
            chatId={chatId}
            className={styles['agent-attachments']}
          />
          {!isStreaming && message.content.trim() && (
            <AgentActions>
              <MessageActions messageId={message.id} contentText={message.content} />
            </AgentActions>
          )}
        </>
      )}
    </MessageRow>
  );
});

interface FeedItem {
  entry: AgentChannelItem;
  isGrouped: boolean;
}

function feedKey({ message, turn }: AgentChannelItem): string {
  return message ? (message.source_message_id ?? message.id) : turn.messageId;
}

function isGroupedWithPrevious(message: ChannelMessage, previous: ChannelMessage | undefined) {
  return (
    previous?.author_type === 'agent' &&
    previous.member_id === message.member_id &&
    Date.parse(message.created_at) - Date.parse(previous.created_at) < GROUP_WINDOW_MS
  );
}

function memberStatus(members: ChannelMember[], singular: string, plural: string): string {
  return `${joinNames(members.map((member) => member.display_name))} ${members.length === 1 ? singular : plural}`;
}

interface ChannelTypingRowProps {
  thinking: ChannelMember[];
  typing: ChannelMember[];
  waiting: ChannelMember[];
  answering: ChannelMember[];
  retrying: ChannelMember[];
  unavailable: ChannelMember[];
  chatId: string;
  reasons: Record<string, string>;
}

const ChannelTypingRow = memo(function ChannelTypingRow({
  thinking,
  typing,
  waiting,
  answering,
  retrying,
  unavailable,
  chatId,
  reasons,
}: ChannelTypingRowProps) {
  const modelMap = useModelMap({ machineId: useChatMachineId(chatId) });
  const text = [
    typing.length > 0 && memberStatus(typing, 'is typing', 'are typing'),
    thinking.length > 0 && memberStatus(thinking, 'is thinking…', 'are thinking…'),
    waiting.length > 0 &&
      memberStatus(waiting, 'is waiting for approval', 'are waiting for approval'),
    answering.length > 0 &&
      memberStatus(answering, 'is waiting for your answer', 'are waiting for your answer'),
    retrying.length > 0 &&
      memberStatus(retrying, 'hit an error, retrying soon', 'hit errors, retrying soon'),
    unavailable.length > 0 && memberStatus(unavailable, 'is unavailable', 'are unavailable'),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <div aria-live="polite">
      <StatusIndicator
        leading={
          <span className={styles['typing-icons']}>
            {[...typing, ...thinking, ...waiting, ...answering, ...retrying, ...unavailable].map(
              (member) => (
                <ProviderIcon
                  key={member.id}
                  agentKind={resolveAgentKind(modelMap, member.model_id)}
                  className={styles['author-icon']}
                />
              ),
            )}
          </span>
        }
        text={text}
        caretBlinking={thinking.length > 0 || typing.length > 0}
      />
      {[...retrying, ...unavailable].map(
        (member) =>
          reasons[member.id] && (
            <p key={member.id} className={styles['member-reason']}>
              {member.display_name}: {reasons[member.id]}
            </p>
          ),
      )}
    </div>
  );
});

interface ChannelApprovalProps {
  channelId: string;
  permission: ChannelPermissionRequest;
  member: ChannelMember | undefined;
}

function ChannelApproval({ channelId, permission, member }: ChannelApprovalProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { chat_id: chatId, member_id: memberId, request } = permission;

  const respond = (optionId: string) =>
    void executePermissionResponse(
      () => permissionService.respondToPermission(chatId, request.request_id, optionId),
      {
        setIsLoading,
        setError,
        errorMessage: 'Failed to respond to approval',
        clearRequest: () =>
          useChannelStore.getState().dropPermission(channelId, memberId, request.request_id),
      },
    );

  return (
    <InlinePermission
      request={request}
      onApprove={respond}
      onReject={respond}
      isLoading={isLoading}
      error={error}
      header={<MemberHeader member={member} meta="needs approval" />}
    />
  );
}

function MemberHeader({ member, meta }: { member: ChannelMember | undefined; meta: string }) {
  const modelMap = useModelMap({ machineId: useChatMachineId(member?.chat_id) });
  return (
    <div className={styles.author}>
      <ProviderIcon
        agentKind={resolveAgentKind(modelMap, member?.model_id)}
        className={styles['author-icon']}
      />
      <span className={styles['author-name']}>{member?.display_name ?? 'agent'}</span>
      <span className={styles['author-meta']}>{meta}</span>
    </div>
  );
}

interface ChannelQuestionProps {
  elicitation: ChannelElicitationRequest;
  member: ChannelMember | undefined;
}

function ChannelQuestion({ elicitation, member }: ChannelQuestionProps) {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answered, setAnswered] = useState(false);
  const { chat_id: chatId, request } = elicitation;

  const respond = (action: ElicitationAction, content: ElicitationContent | null) =>
    void executePermissionResponse(
      () => elicitationService.respondToElicitation(chatId, request.request_id, action, content),
      {
        setIsLoading,
        setError,
        errorMessage: 'Failed to send your answer',
        clearRequest: () => setAnswered(true),
      },
    );

  if (answered) return null;
  return (
    <div className={elicitationStyles['inline-elicitation']}>
      <MemberHeader member={member} meta="has a question" />
      <ElicitationInline
        request={request}
        onSubmit={(content) => respond('accept', content)}
        onSkip={() => respond('decline', null)}
        onCancel={() => respond('cancel', null)}
        isLoading={isLoading}
        error={error}
      />
    </div>
  );
}

function ChannelEmptyState({ channel }: { channel: Channel }) {
  const modelMap = useModelMap({ machineId: useChatMachineId(channel.anchor_chat_id) });
  return (
    <div className={styles.empty}>
      <div className={styles['empty-icons']}>
        {channel.members.map((member) => (
          <span key={member.id} className={styles['empty-icon-circle']}>
            <ProviderIcon
              agentKind={resolveAgentKind(modelMap, member.model_id)}
              className={styles['empty-icon']}
            />
          </span>
        ))}
      </div>
      <h2 className={styles['empty-title']}>#{channel.name}</h2>
      <p className={styles['empty-subtitle']}>
        {`${joinNames(channel.members.map((member) => member.display_name))} will reply when they have something to add.`}
      </p>
    </div>
  );
}

export function ChannelView({ channel }: { channel: Channel }) {
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = useChannelLive(
    channel.id,
    channel.members,
  );
  const machineId = useChatMachineId(channel.anchor_chat_id);
  const machineOnline = useMachineStatus(machineId) === 'online';
  const machineLabel = useMachineName(machineId);
  const location = useLocation();
  // A first message that failed to post from the New thread modal lands here to retry
  const [draft, setDraft] = useState(
    () => (location.state as { initialDraft?: string } | null)?.initialDraft ?? '',
  );
  // Router state survives a reload, which would restore the draft after it was sent
  const navigate = useNavigate();
  useMountEffect(() => {
    if (draft) navigate(location, { replace: true, state: null });
  });
  const { copiedMessageId, handleCopy } = useClipboard({ chatId: channel.id });

  const messagesById = useChannelStore(
    (state) => state.channels[channel.id]?.messages ?? EMPTY_MESSAGES,
  );
  const isSynced = useChannelStore((state) => state.channels[channel.id]?.synced ?? false);
  const permissions = useChannelStore(
    (state) => state.channels[channel.id]?.permissions ?? EMPTY_PERMISSIONS,
  );
  const activity = useChannelActivity(channel);
  const elicitations = activity.elicitations ?? EMPTY_ELICITATIONS;
  const queuedMessages = useChannelQueueStore(
    (state) => state.queues.get(channel.id) ?? EMPTY_QUEUE,
  );
  const handleCancelQueued = useCallback(
    (messageId: string) =>
      void useChannelQueueStore.getState().removeMessage(channel.id, messageId),
    [channel.id],
  );
  const handleEditQueued = useCallback(
    (messageId: string, content: string) =>
      void useChannelQueueStore.getState().updateQueuedMessage(channel.id, messageId, content),
    [channel.id],
  );
  const handleSendQueuedNow = useCallback(
    (messageId: string) => sendChannelQueuedMessageNow(channel.id, messageId),
    [channel.id],
  );

  const messages = useMemo(
    () =>
      Object.values(messagesById)
        .filter((message) => message.status !== 'deleted')
        .sort((a, b) => a.seq - b.seq),
    [messagesById],
  );
  const turns = useChannelTurnStore((state) => state.turns);
  const channelTurns = useMemo(
    () => Object.values(turns).filter((turn) => turn.channelId === channel.id),
    [turns, channel.id],
  );
  const turnMessageIds = useChannelTurnStore(
    useShallow((state) =>
      Object.values(state.turns).flatMap((turn) =>
        turn.channelId === channel.id ? [turn.messageId] : [],
      ),
    ),
  );
  const streamingTurnIds = useMemo(() => new Set(turnMessageIds), [turnMessageIds]);
  const visibleMessages = useMemo(
    () =>
      messages.filter(
        (m) =>
          m.status !== 'streaming' ||
          m.content ||
          m.attachments.length ||
          (m.source_message_id && streamingTurnIds.has(m.source_message_id)),
      ),
    [messages, streamingTurnIds],
  );
  const mentionHandles = useMemo(
    () => new Set(channelMentionHandles(channel.members).map((name) => name.toLowerCase())),
    [channel.members],
  );
  const membersById = useMemo(
    () =>
      new Map(
        [...channel.members, ...(channel.former_members ?? [])].map((member) => [
          member.id,
          member,
        ]),
      ),
    [channel.members, channel.former_members],
  );
  const {
    thinkingMembers,
    typingMembers,
    waitingMembers,
    answeringMembers,
    retryingMembers,
    unavailableMembers,
    memberReasons,
  } = useMemo(() => {
    const approvingIds = new Set(permissions.map((p) => p.member_id));
    const waitingIds = new Set([...permissions, ...elicitations].map((p) => p.member_id));
    const typingIds = new Set(
      messages.flatMap((m) => (m.status === 'streaming' && m.member_id ? [m.member_id] : [])),
    );
    const activeIds = new Set(activity.member_ids);
    const retryingIds = new Set(activity.retrying_member_ids);
    const memberReasons = { ...activity.member_errors, ...activity.unavailable_members };
    return {
      thinkingMembers: channel.members.filter(
        (member) =>
          activeIds.has(member.id) && !typingIds.has(member.id) && !waitingIds.has(member.id),
      ),
      typingMembers: channel.members.filter(
        (member) => typingIds.has(member.id) && !waitingIds.has(member.id),
      ),
      waitingMembers: channel.members.filter((member) => approvingIds.has(member.id)),
      answeringMembers: channel.members.filter(
        (member) => waitingIds.has(member.id) && !approvingIds.has(member.id),
      ),
      retryingMembers: channel.members.filter((member) => retryingIds.has(member.id)),
      unavailableMembers: channel.members.filter(
        (member) => activity.unavailable_members?.[member.id] !== undefined,
      ),
      memberReasons,
    };
  }, [messages, permissions, elicitations, activity, channel.members]);
  const isBusy =
    thinkingMembers.length > 0 ||
    typingMembers.length > 0 ||
    waitingMembers.length > 0 ||
    answeringMembers.length > 0 ||
    retryingMembers.length > 0;
  const feed = useMemo<FeedItem[]>(() => {
    const turnsByMessageId = new Map(channelTurns.map((turn) => [turn.messageId, turn]));
    const rowSources = new Set(messages.map((message) => message.source_message_id));
    const pending = channelTurns
      .filter((turn) => !rowSources.has(turn.messageId) && memberTurnTrace(turn.events).length > 0)
      .sort((a, b) => a.startedAt - b.startedAt || a.memberId.localeCompare(b.memberId));
    return [
      ...visibleMessages.map((message, index) => ({
        entry: {
          message,
          turn: message.source_message_id
            ? turnsByMessageId.get(message.source_message_id)
            : undefined,
        },
        isGrouped: isGroupedWithPrevious(message, visibleMessages[index - 1]),
      })),
      ...pending.map((turn) => ({ entry: { message: undefined, turn }, isGrouped: false })),
    ];
  }, [channelTurns, messages, visibleMessages]);
  const shownMemberKey = feed
    .flatMap(({ entry }) => (entry.turn ? [entry.turn.memberId] : []))
    .join(',');
  const shownMemberIds = useMemo(() => new Set(shownMemberKey.split(',')), [shownMemberKey]);
  const statusThinking = useMemo(
    () => thinkingMembers.filter((member) => !shownMemberIds.has(member.id)),
    [thinkingMembers, shownMemberIds],
  );
  const statusTyping = useMemo(
    () => typingMembers.filter((member) => !shownMemberIds.has(member.id)),
    [typingMembers, shownMemberIds],
  );
  const showStatusRow =
    statusThinking.length > 0 ||
    statusTyping.length > 0 ||
    waitingMembers.length > 0 ||
    answeringMembers.length > 0 ||
    retryingMembers.length > 0 ||
    unavailableMembers.length > 0;

  const trailMessages = useMemo<TrailMessage[]>(
    () =>
      visibleMessages.map((message) => ({
        id: message.id,
        content_text: message.content,
        role: message.author_type === 'agent' ? 'assistant' : 'user',
      })),
    [visibleMessages],
  );

  const { scrollerRef, showScrollButton, containerRefCallback, scrollToBottom } = useChatScroll({
    chatId: channel.id,
    messages: visibleMessages,
    lastReplyStreams: false,
    streamingTurnIds,
    pendingUserMessageId: null,
    latestUserMessageId: null,
    hasNextPage,
    isFetchingNextPage,
    fetchNextPage,
  });

  return (
    <SetChatInputMessageContext.Provider value={setDraft}>
      <ChatCopiedMessageProvider copiedMessageId={copiedMessageId} onCopy={handleCopy}>
        <ConversationLayout
          showScrollButton={showScrollButton}
          onScrollToBottom={scrollToBottom}
          composerBanner={
            <ChatQueueBanner
              messages={queuedMessages}
              onCancel={handleCancelQueued}
              onEdit={handleEditQueued}
              onSendNow={handleSendQueuedNow}
            />
          }
          composer={
            <ChannelComposer
              channel={channel}
              isBusy={isBusy}
              onSend={scrollToBottom}
              draft={draft}
              setDraft={setDraft}
              disabled={!machineOnline}
              placeholder={machineOnline ? undefined : `${machineLabel} is offline — read-only`}
            />
          }
        >
          {messages.length === 0 ? (
            isSynced ? (
              <ChannelEmptyState channel={channel} />
            ) : (
              machineOnline && <ChatSkeleton messageCount={3} />
            )
          ) : (
            <>
              <ConversationScroller ref={containerRefCallback}>
                <ConversationOlderPages
                  hasNextPage={hasNextPage}
                  isFetchingNextPage={isFetchingNextPage}
                />
                {feed.map(({ entry, isGrouped }, index) => {
                  const { message } = entry;
                  const isLatest = index === feed.length - 1;
                  const memberId = message ? message.member_id : entry.turn.memberId;
                  return (
                    <div key={feedKey(entry)} data-message-id={message?.id}>
                      <ConversationColumn>
                        {message?.author_type === 'user' ? (
                          <MessageRow isLatest={isLatest}>
                            <UserBubble>
                              <MessageAttachments
                                attachments={message.attachments}
                                chatId={channel.anchor_chat_id}
                                className={styles.attachments}
                              />
                              <MarkDown content={message.content} mentions="all" />
                            </UserBubble>
                            {message.content.trim() && (
                              <UserActions>
                                <MessageActions
                                  messageId={message.id}
                                  contentText={message.content}
                                />
                              </UserActions>
                            )}
                          </MessageRow>
                        ) : (
                          <AgentChannelMessage
                            {...entry}
                            member={memberId ? membersById.get(memberId) : undefined}
                            chatId={channel.anchor_chat_id}
                            isLatest={isLatest}
                            isGrouped={isGrouped}
                            mentionHandles={mentionHandles}
                          />
                        )}
                      </ConversationColumn>
                    </div>
                  );
                })}
                {permissions.map((permission) => (
                  <ConversationColumn
                    key={`${permission.member_id}:${permission.request.request_id}`}
                  >
                    <ChannelApproval
                      channelId={channel.id}
                      permission={permission}
                      member={membersById.get(permission.member_id)}
                    />
                  </ConversationColumn>
                ))}
                {elicitations.map((elicitation) => (
                  <ConversationColumn
                    key={`${elicitation.member_id}:${elicitation.request.request_id}`}
                  >
                    <ChannelQuestion
                      elicitation={elicitation}
                      member={membersById.get(elicitation.member_id)}
                    />
                  </ConversationColumn>
                ))}
                {showStatusRow && (
                  <ConversationColumn>
                    <ChannelTypingRow
                      thinking={statusThinking}
                      typing={statusTyping}
                      waiting={waitingMembers}
                      answering={answeringMembers}
                      retrying={retryingMembers}
                      unavailable={unavailableMembers}
                      chatId={channel.anchor_chat_id}
                      reasons={memberReasons}
                    />
                  </ConversationColumn>
                )}
                <ChatSelectionActions
                  chatId={channel.anchor_chat_id}
                  defaultModelId={channel.members[0].model_id}
                  scrollerRef={scrollerRef}
                />
              </ConversationScroller>
              <MessageTrail messages={trailMessages} scrollerRef={scrollerRef} />
              <FindInChat key={channel.id} scrollerRef={scrollerRef} />
            </>
          )}
        </ConversationLayout>
      </ChatCopiedMessageProvider>
    </SetChatInputMessageContext.Provider>
  );
}
