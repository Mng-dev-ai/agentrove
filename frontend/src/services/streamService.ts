import { queryKeys } from '@/hooks/queries/queryKeys';
import { CHANNELS_STALE_MS, markChannelViewed } from '@/hooks/queries/useChannelQueries';
import { queryClient } from '@/lib/queryClient';
import { useStreamStore } from '@/store/streamStore';
import { useElicitationStore } from '@/store/elicitationStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useChannelQueueStore, useMessageQueueStore } from '@/store/messageQueueStore';
import { useChannelStore } from '@/store/channelStore';
import { useChannelTurnStore } from '@/store/channelTurnStore';
import { channelMachineId } from '@/store/machineOrigin';
import {
  isChannelEnvelope,
  type ChannelCompletion,
  type ChannelEnvelope,
  type ChannelMessage,
} from '@/types/channel.types';
import type { ChatRequest, ServerNotification } from '@/types/chat.types';
import type {
  ActiveStream,
  ApiStreamResponse,
  QueueProcessingData,
  StreamEnvelope,
} from '@/types/stream.types';
import { StreamProcessingError } from '@/types/stream.types';
import { chatService } from '@/services/chatService';
import { streamConnection } from '@/services/streamConnection';
import { reconcileOrphan } from '@/utils/activeStreams';
import { logger } from '@/utils/logger';
import { mergeVideoAttachments } from '@/utils/message';
import { authStorage, chatStorage } from '@/utils/storage';

export interface StreamOptions {
  chatId: string;
  request: ChatRequest;
  signal?: AbortSignal;
  onEnvelope?: (envelope: StreamEnvelope) => void;
  onComplete?: (
    messageId?: string,
    streamId?: string,
    terminalKind?: 'complete' | 'cancelled',
    durationMs?: number | null,
    notification?: ServerNotification,
  ) => void;
  onError?: (error: Error, messageId?: string, streamId?: string) => void;
  onQueueProcess?: (data: QueueProcessingData) => void;
}

interface StreamReconnectOptions {
  chatId: string;
  messageId: string;
  afterSeq?: number;
  onEnvelope?: (envelope: StreamEnvelope) => void;
  onComplete?: (
    messageId?: string,
    streamId?: string,
    terminalKind?: 'complete' | 'cancelled',
    durationMs?: number | null,
    notification?: ServerNotification,
  ) => void;
  onError?: (error: Error, messageId?: string, streamId?: string) => void;
  onQueueProcess?: (data: QueueProcessingData) => void;
}

export type ChannelNotice =
  | Extract<ChannelEnvelope, { kind: 'channel_permission_request' }>
  | { kind: 'channel_completed' | 'channel_asked'; channelId: string; payload: ChannelCompletion };

class StreamService {
  private readonly maxRecentSeqPerChat = 4096;
  private readonly recentSeqByChat = new Map<string, Set<number>>();
  private channelNoticeListener: ((notice: ChannelNotice) => void) | null = null;

  constructor() {
    streamConnection.configure({
      onOpen: ({ afterGap }) => {
        useChannelStore.getState().bumpStreamEpoch();
        void queryClient.invalidateQueries({
          queryKey: queryKeys.channelsAll,
          predicate: (query) => afterGap || query.isStaleByTime(CHANNELS_STALE_MS),
        });
      },
      onEnvelopeData: (raw) => this.handleEnvelopeData(raw),
      onConnectionFailure: (chatIds) => this.failStreamsForChats(chatIds),
    });
  }

  private parseStreamEvent<T>(data: string): T | null {
    try {
      return JSON.parse(data) as T;
    } catch (err) {
      logger.error('Stream event parsing failed', 'streamService', err);
      return null;
    }
  }

  private cleanupStream(
    streamId: string,
    error?: Error,
    messageId?: string,
    streamPublicId?: string,
  ): void {
    const currentStream = useStreamStore.getState().getStream(streamId);
    if (!currentStream) return;

    const errorCallback = currentStream.callbacks?.onError;
    const streamMessageId = currentStream.messageId ?? messageId;

    useStreamStore.getState().removeStream(streamId);

    if (error && errorCallback) {
      errorCallback(error, streamMessageId, streamPublicId);
    }
  }

  private markSeqSeen(chatId: string, seq: number): boolean {
    let seen = this.recentSeqByChat.get(chatId);
    if (!seen) {
      seen = new Set<number>();
      this.recentSeqByChat.set(chatId, seen);
    }

    if (seen.has(seq)) {
      return false;
    }

    seen.add(seq);

    if (seen.size > this.maxRecentSeqPerChat) {
      const overflow = seen.size - this.maxRecentSeqPerChat;
      let removed = 0;
      for (const value of seen) {
        seen.delete(value);
        removed += 1;
        if (removed >= overflow) {
          break;
        }
      }
    }

    return true;
  }

  private maybeHandleQueueEvent(envelope: StreamEnvelope, chatId: string): void {
    if (envelope.kind !== 'queue_processing') return;

    const { payload } = envelope;

    if (!payload?.queued_message_id || !payload?.assistant_message_id) return;

    useMessageQueueStore.getState().removeLocalOnly(chatId, payload.queued_message_id);

    const stream = useStreamStore.getState().getStreamByChat(chatId);
    if (!stream) return;

    // A replayed handoff from an older turn must not repoint the stream backwards.
    if (envelope.messageId !== stream.messageId) return;

    if (payload.assistant_message_id !== stream.messageId) {
      useStreamStore
        .getState()
        .updateStreamMessageId(chatId, stream.messageId, payload.assistant_message_id);
    }

    if (stream.callbacks?.onQueueProcess && payload.user_message_id && payload.content) {
      stream.callbacks.onQueueProcess({
        queuedMessageId: payload.queued_message_id,
        userMessageId: payload.user_message_id,
        assistantMessageId: payload.assistant_message_id,
        checkpointId: payload.checkpoint_id ?? null,
        content: payload.content,
        modelId: payload.model_id,
        attachments: mergeVideoAttachments(payload).attachments,
        // Handoff comes from the finishing stream — messageId is the prior turn.
        priorMessageId: envelope.messageId,
        priorDurationMs:
          typeof payload.prior_duration_ms === 'number' ? payload.prior_duration_ms : null,
      });
    }
  }

  onChannelNotice(listener: (notice: ChannelNotice) => void): () => void {
    this.channelNoticeListener = listener;
    return () => {
      if (this.channelNoticeListener === listener) this.channelNoticeListener = null;
    };
  }

  private handleChannelReply(channelId: string): void {
    if (channelId in useChannelStore.getState().channels) {
      void markChannelViewed(queryClient, channelId);
    } else {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.channels(channelMachineId(channelId)),
      });
    }
  }

  private dropFinishedTurn(message: ChannelMessage): void {
    const turn = Object.values(useChannelTurnStore.getState().turns).find(
      (candidate) => candidate.messageId === message.source_message_id,
    );
    if (turn) useChannelTurnStore.getState().drop(turn.chatId);
  }

  private handleEnvelopeData(raw: string): void {
    const parsed = this.parseStreamEvent<StreamEnvelope | ChannelEnvelope>(raw);
    if (isChannelEnvelope(parsed)) {
      if (parsed.kind === 'channel_queue_sent') {
        useChannelQueueStore.getState().removeLocalOnly(parsed.channelId, parsed.payload.id);
      } else {
        useChannelStore.getState().applyEnvelope(parsed);
        if (parsed.kind === 'channel_permission_request') this.channelNoticeListener?.(parsed);
        if (
          parsed.kind === 'channel_member_activity' &&
          useChannelStore.getState().activity[parsed.channelId] === parsed.payload
        ) {
          if (parsed.payload.asked) {
            this.channelNoticeListener?.({
              kind: 'channel_asked',
              channelId: parsed.channelId,
              payload: parsed.payload.asked,
            });
          }
          if (parsed.payload.completed) {
            this.channelNoticeListener?.({
              kind: 'channel_completed',
              channelId: parsed.channelId,
              payload: parsed.payload.completed,
            });
          }
        }
        if (
          parsed.kind === 'channel_message' &&
          parsed.payload.message.author_type === 'agent' &&
          parsed.payload.message.status !== 'streaming'
        ) {
          this.dropFinishedTurn(parsed.payload.message);
          this.handleChannelReply(parsed.channelId);
        }
      }
      return;
    }
    if (!parsed?.chatId) return;
    const chatId = parsed.chatId;

    // Channel member chats render in their channel's feed, never as a chat stream.
    if (useChannelTurnStore.getState().owns(chatId)) {
      useChannelTurnStore.getState().apply(parsed);
      return;
    }

    // Ignore unregistered chats (e.g. sub-threads) — advancing their cursor would skip content on later replay.
    const currentStream = useStreamStore.getState().getStreamByChat(chatId);
    if (!currentStream) return;
    const streamId = currentStream.id;

    const seq = Number(parsed.seq);
    if (!Number.isFinite(seq) || seq <= 0) {
      return;
    }

    if (!this.markSeqSeen(chatId, seq)) {
      return;
    }

    const lastSeq = Number(chatStorage.getEventId(chatId) || 0);
    if (seq > lastSeq) {
      chatStorage.setEventId(chatId, String(seq));
    }

    if (parsed.kind === 'user_steering') {
      useMessageQueueStore.getState().removeLocalOnly(chatId, parsed.payload.queued_message_id);
    }

    // Handoff is owned by maybeHandleQueueEvent — onEnvelope would clear its pending id.
    if (parsed.kind === 'queue_processing') {
      this.maybeHandleQueueEvent(parsed, chatId);
      return;
    }

    const isForActiveMessage = parsed.messageId === currentStream.messageId;
    if (!isForActiveMessage) {
      return;
    }

    currentStream.callbacks?.onEnvelope?.(parsed);

    if (parsed.kind === 'complete' || parsed.kind === 'cancelled') {
      const { callbacks } = currentStream;
      const durationMs =
        typeof parsed.payload?.duration_ms === 'number' ? parsed.payload.duration_ms : null;
      useStreamStore.getState().removeStream(streamId);
      usePermissionStore.getState().clearPermissionRequests(chatId);
      useElicitationStore.getState().clearElicitationRequests(chatId);
      const hasNewerTurn = this.resyncNewerTurn(chatId);
      // Only successful finish earns the sidebar "Done" badge.
      if (parsed.kind === 'complete' && !hasNewerTurn) {
        useStreamStore.getState().markCompleted(chatId);
      }
      callbacks?.onComplete?.(
        parsed.messageId,
        parsed.streamId,
        parsed.kind,
        durationMs,
        parsed.kind === 'complete' ? parsed.payload.notification : undefined,
      );
      return;
    }

    if (parsed.kind === 'error') {
      usePermissionStore.getState().clearPermissionRequests(chatId);
      useElicitationStore.getState().clearElicitationRequests(chatId);
      const message =
        typeof parsed.payload?.error === 'string' ? parsed.payload.error : 'An error occurred';
      const wrappedError = new StreamProcessingError(
        'Error processing completion stream',
        new Error(message),
      );
      this.cleanupStream(streamId, wrappedError, parsed.messageId, parsed.streamId);
      this.resyncNewerTurn(chatId);
    }
  }

  // An entry that outlives its chat's ended stream is a newer turn, whose approvals were
  // cleared with the old one's.
  private resyncNewerTurn(chatId: string): boolean {
    const newerTurn = useStreamStore
      .getState()
      .activeStreamMetadata.find((meta) => meta.chatId === chatId);
    if (!newerTurn) return false;
    void reconcileOrphan(newerTurn, () => false, 'streamService');
    return true;
  }

  // Shared connection gave up — fail every stream on it.
  private failStreamsForChats(chatIds: string[]): void {
    for (const chatId of chatIds) {
      const stream = useStreamStore.getState().getStreamByChat(chatId);
      if (!stream) continue;
      this.cleanupStream(
        stream.id,
        new StreamProcessingError('Stream connection error'),
        stream.messageId,
      );
    }
  }

  private finalizeStreamAsCancelled(stream: ActiveStream): void {
    stream.callbacks?.onComplete?.(
      stream.messageId,
      undefined,
      'cancelled',
      Date.now() - stream.startTime,
    );
    useStreamStore.getState().removeStream(stream.id);
    usePermissionStore.getState().clearPermissionRequests(stream.chatId);
    useElicitationStore.getState().clearElicitationRequests(stream.chatId);
  }

  // Register + requestReplay so pre-registration events aren't dropped on an open feed.
  private registerAndReplay(
    chatId: string,
    messageId: string,
    options: StreamOptions | StreamReconnectOptions,
  ): void {
    // A start or status answer can arrive after sign-out dropped the session's streams.
    if (!authStorage.getToken()) return;
    useStreamStore.getState().addStream({
      id: crypto.randomUUID(),
      chatId,
      messageId,
      startTime: Date.now(),
      isActive: true,
      callbacks: {
        onEnvelope: options.onEnvelope,
        onComplete: options.onComplete,
        onError: options.onError,
        onQueueProcess: options.onQueueProcess,
      },
    });
    streamConnection.requestReplay(chatId);
  }

  async startStream(options: StreamOptions): Promise<ApiStreamResponse> {
    const { messageId, checkpointId, worktreeCwd } = await chatService.createCompletion(
      options.request,
      options.signal,
    );
    this.registerAndReplay(options.chatId, messageId, options);
    return { messageId, checkpointId, worktreeCwd };
  }

  async stopStreamByMessage(chatId: string, messageId: string): Promise<boolean> {
    await chatService.stopStream(chatId);

    // Read after the blocking DELETE — a pre-await handle would finalize twice.
    const stream = useStreamStore.getState().getStreamByChatAndMessage(chatId, messageId);
    if (stream) {
      this.finalizeStreamAsCancelled(stream);
      return true;
    }
    return false;
  }

  async replayStream(options: StreamReconnectOptions): Promise<string> {
    // From-zero replay must not have the dedup window swallow re-sent seqs.
    if (!options.afterSeq || options.afterSeq <= 0) {
      this.recentSeqByChat.delete(options.chatId);
    }
    this.registerAndReplay(options.chatId, options.messageId, options);
    return options.messageId;
  }
}

export const streamService = new StreamService();
