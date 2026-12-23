import { create } from 'zustand';
import type { ActiveStream, StreamMetadata } from '@/types/stream.types';

interface StreamState {
  activeStreams: Map<string, ActiveStream>;
  streamIdByChatMessage: Map<string, string>;
  activeStreamMetadata: StreamMetadata[];
  completedChatIds: Set<string>;
  markCompleted: (chatId: string) => void;
  clearCompleted: (chatId: string) => void;
  addStream: (stream: ActiveStream) => void;
  removeStream: (streamId: string) => void;
  removeAllStreams: () => void;
  getStream: (streamId: string) => ActiveStream | undefined;
  getStreamByChatAndMessage: (chatId: string, messageId: string) => ActiveStream | undefined;
  getStreamByChat: (chatId: string) => ActiveStream | undefined;
  updateStreamCallbacks: (
    chatId: string,
    messageId: string,
    callbacks: ActiveStream['callbacks'],
  ) => void;
  updateStreamMessageId: (chatId: string, oldMessageId: string, newMessageId: string) => void;
  removeStreamMetadata: (chatId: string) => void;
  addStreamMetadata: (metadata: StreamMetadata) => void;
  addStreamMetadataIfAbsent: (metadata: StreamMetadata) => void;
}

// Held from before a send clears its draft until the send settles. Counted: a composer send
// and /btw can start on one chat at once, and each must release only its own hold.
export const turnStartsByChat = new Map<string, number>();

export function beginTurnStart(chatId: string): void {
  turnStartsByChat.set(chatId, (turnStartsByChat.get(chatId) ?? 0) + 1);
}

export function endTurnStart(chatId: string): void {
  const count = (turnStartsByChat.get(chatId) ?? 0) - 1;
  if (count > 0) turnStartsByChat.set(chatId, count);
  else turnStartsByChat.delete(chatId);
}

function getChatMessageKey(chatId: string, messageId: string): string {
  return `${chatId}:${messageId}`;
}

const upsertStreamMetadata = (
  metadata: StreamMetadata[],
  entry: StreamMetadata,
): StreamMetadata[] => {
  const existingIndex = metadata.findIndex((item) => item.chatId === entry.chatId);
  if (existingIndex === -1) {
    return [...metadata, entry];
  }

  const nextMetadata = [...metadata];
  nextMetadata[existingIndex] = entry;
  return nextMetadata;
};

const removeStreamMetadataEntry = (metadata: StreamMetadata[], chatId: string): StreamMetadata[] =>
  metadata.filter((item) => item.chatId !== chatId);

const shutdownStream = (stream: ActiveStream) => {
  // Multiplexed connection reconciles from the store — no per-stream socket.
  stream.isActive = false;
  stream.callbacks = undefined;
};

export const useStreamStore = create<StreamState>((set, get) => ({
  activeStreams: new Map<string, ActiveStream>(),
  streamIdByChatMessage: new Map<string, string>(),
  activeStreamMetadata: [],
  // Successful finishes since last view — sidebar "Done" badge until opened.
  completedChatIds: new Set<string>(),

  markCompleted: (chatId: string) => {
    set((state) => {
      const next = new Set(state.completedChatIds);
      next.add(chatId);
      return { completedChatIds: next };
    });
  },

  clearCompleted: (chatId: string) => {
    set((state) => {
      if (!state.completedChatIds.has(chatId)) return state;
      const next = new Set(state.completedChatIds);
      next.delete(chatId);
      return { completedChatIds: next };
    });
  },

  addStream: (stream: ActiveStream) => {
    set((state) => {
      const nextStreams = new Map(state.activeStreams);
      const nextIndex = new Map(state.streamIdByChatMessage);

      nextStreams.set(stream.id, stream);
      nextIndex.set(getChatMessageKey(stream.chatId, stream.messageId), stream.id);

      let nextCompleted = state.completedChatIds;
      if (nextCompleted.has(stream.chatId)) {
        nextCompleted = new Set(nextCompleted);
        nextCompleted.delete(stream.chatId);
      }

      return {
        completedChatIds: nextCompleted,
        activeStreams: nextStreams,
        streamIdByChatMessage: nextIndex,
        activeStreamMetadata: upsertStreamMetadata(state.activeStreamMetadata, {
          chatId: stream.chatId,
          messageId: stream.messageId,
          startTime: stream.startTime,
        }),
      };
    });
  },

  removeStream: (streamId: string) => {
    set((state) => {
      const stream = state.activeStreams.get(streamId);
      if (!stream) return state;

      shutdownStream(stream);
      const nextStreams = new Map(state.activeStreams);
      const nextIndex = new Map(state.streamIdByChatMessage);

      nextStreams.delete(streamId);
      nextIndex.delete(getChatMessageKey(stream.chatId, stream.messageId));

      const hasOtherStreamsForChat = Array.from(nextStreams.values()).some(
        (item) => item.chatId === stream.chatId && item.isActive,
      );
      return {
        activeStreams: nextStreams,
        streamIdByChatMessage: nextIndex,
        activeStreamMetadata: hasOtherStreamsForChat
          ? state.activeStreamMetadata
          : state.activeStreamMetadata.filter(
              // A replayed end must not clear a newer turn a resync already recorded.
              (item) => item.chatId !== stream.chatId || item.messageId !== stream.messageId,
            ),
      };
    });
  },

  removeAllStreams: () => {
    get().activeStreams.forEach(shutdownStream);
    set({
      activeStreams: new Map(),
      streamIdByChatMessage: new Map(),
      activeStreamMetadata: [],
      completedChatIds: new Set(),
    });
  },

  getStream: (streamId: string) => get().activeStreams.get(streamId),

  getStreamByChatAndMessage: (chatId: string, messageId: string) => {
    const state = get();
    const streamId = state.streamIdByChatMessage.get(getChatMessageKey(chatId, messageId));
    return streamId ? state.activeStreams.get(streamId) : undefined;
  },

  getStreamByChat: (chatId: string) => {
    const state = get();
    for (const stream of state.activeStreams.values()) {
      if (stream.chatId === chatId && stream.isActive) {
        return stream;
      }
    }
    return undefined;
  },

  updateStreamCallbacks: (
    chatId: string,
    messageId: string,
    callbacks: ActiveStream['callbacks'],
  ) => {
    const stream = get().getStreamByChatAndMessage(chatId, messageId);
    if (stream && stream.isActive) {
      stream.callbacks = callbacks;
    }
  },

  updateStreamMessageId: (chatId: string, oldMessageId: string, newMessageId: string) => {
    set((state) => {
      const streamId = state.streamIdByChatMessage.get(getChatMessageKey(chatId, oldMessageId));
      if (!streamId) return state;

      const stream = state.activeStreams.get(streamId);
      if (!stream) return state;

      // Queue handoff reuses the stream for a new turn — restart thinking/cancel clocks.
      const updatedStream = { ...stream, messageId: newMessageId, startTime: Date.now() };
      const nextStreams = new Map(state.activeStreams);
      nextStreams.set(streamId, updatedStream);

      const nextIndex = new Map(state.streamIdByChatMessage);
      nextIndex.delete(getChatMessageKey(chatId, oldMessageId));
      nextIndex.set(getChatMessageKey(chatId, newMessageId), streamId);

      return {
        activeStreams: nextStreams,
        streamIdByChatMessage: nextIndex,
        activeStreamMetadata: upsertStreamMetadata(state.activeStreamMetadata, {
          chatId: stream.chatId,
          messageId: newMessageId,
          startTime: updatedStream.startTime,
        }),
      };
    });
  },

  removeStreamMetadata: (chatId: string) => {
    set((state) => {
      const nextStreams = new Map(state.activeStreams);
      const nextIndex = new Map(state.streamIdByChatMessage);

      for (const [id, stream] of state.activeStreams.entries()) {
        if (stream.chatId === chatId) {
          shutdownStream(stream);
          nextStreams.delete(id);
          nextIndex.delete(getChatMessageKey(stream.chatId, stream.messageId));
        }
      }

      return {
        activeStreams: nextStreams,
        streamIdByChatMessage: nextIndex,
        activeStreamMetadata: removeStreamMetadataEntry(state.activeStreamMetadata, chatId),
      };
    });
  },

  addStreamMetadata: (metadata: StreamMetadata) => {
    set((state) => {
      return {
        activeStreamMetadata: upsertStreamMetadata(state.activeStreamMetadata, metadata),
      };
    });
  },

  addStreamMetadataIfAbsent: (metadata: StreamMetadata) => {
    // Keep existing entries so restoration doesn't reset a live startTime.
    set((state) =>
      state.activeStreamMetadata.some((item) => item.chatId === metadata.chatId)
        ? state
        : { activeStreamMetadata: [...state.activeStreamMetadata, metadata] },
    );
  },
}));
