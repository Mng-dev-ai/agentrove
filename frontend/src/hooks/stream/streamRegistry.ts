import { StreamContentBuffer } from '@/utils/stream';
import type { AssistantStreamEvent } from '@/types/chat.types';
import type { StreamEnvelope } from '@/types/stream.types';
import type { StreamSessionState } from '@/hooks/stream/messageUpdates';

// Module-level so chat-switch remounts don't destroy live stream state; these
// functions are the only writers, keeping a stream's buffer and session paired.
const streamBuffers = new Map<string, StreamContentBuffer>();
const streamSessions = new Map<string, StreamSessionState>();
const pendingStopEnvelopesByMessage = new Map<string, StreamEnvelope[]>();
const gitRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const recentSeqByChat = new Map<string, Set<number>>();
const GIT_REFRESH_INTERVAL_MS = 3000;
const MAX_RECENT_SEQ_PER_CHAT = 4096;

export function getStreamSession(streamId: string | undefined): StreamSessionState | undefined {
  return streamId ? streamSessions.get(streamId) : undefined;
}

export function getStreamBuffer(streamId: string): StreamContentBuffer | undefined {
  return streamBuffers.get(streamId);
}

export function findStreamIdByMessage(messageId?: string): string | undefined {
  if (!messageId) return undefined;
  for (const [streamId, session] of streamSessions.entries()) {
    if (session.messageId === messageId) {
      return streamId;
    }
  }
  return undefined;
}

export function streamSessionsForChat(chatId: string): Array<[string, StreamSessionState]> {
  return Array.from(streamSessions.entries()).filter(([, session]) => session.chatId === chatId);
}

// Update-if-present; a missing buffer tells the caller to seed one.
export function advanceStreamSession(
  streamId: string,
  messageId: string,
  seq: number,
  chatId: string,
): StreamContentBuffer | undefined {
  const buffer = streamBuffers.get(streamId);
  const session = streamSessions.get(streamId);
  if (!buffer || !session) return undefined;
  session.lastSeq = Math.max(session.lastSeq, seq);
  session.messageId = messageId;
  session.chatId = chatId;
  return buffer;
}

export function createStreamSession(
  streamId: string,
  session: StreamSessionState,
  seedEvents: AssistantStreamEvent[],
  seedText: string,
): StreamContentBuffer {
  const buffer = new StreamContentBuffer(seedEvents, seedText);
  streamBuffers.set(streamId, buffer);
  streamSessions.set(streamId, session);
  return buffer;
}

export function stashPendingStopEnvelope(messageId: string, envelope: StreamEnvelope): void {
  const envelopes = pendingStopEnvelopesByMessage.get(messageId) ?? [];
  envelopes.push(envelope);
  pendingStopEnvelopesByMessage.set(messageId, envelopes);
}

export function takePendingStopEnvelopes(messageId: string): StreamEnvelope[] {
  const envelopes = pendingStopEnvelopesByMessage.get(messageId) ?? [];
  pendingStopEnvelopesByMessage.delete(messageId);
  return envelopes;
}

export function clearStreamSession(streamId: string | undefined): void {
  if (!streamId) return;
  streamBuffers.delete(streamId);
  streamSessions.delete(streamId);
}

export function markSeqSeen(chatId: string, seq: number): boolean {
  let seen = recentSeqByChat.get(chatId);
  if (!seen) {
    seen = new Set<number>();
    recentSeqByChat.set(chatId, seen);
  }

  if (seen.has(seq)) {
    return false;
  }

  seen.add(seq);

  if (seen.size > MAX_RECENT_SEQ_PER_CHAT) {
    const overflow = seen.size - MAX_RECENT_SEQ_PER_CHAT;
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

export function forgetSeenSeqs(chatId: string): void {
  recentSeqByChat.delete(chatId);
}

export function clearAllStreamState(): void {
  streamBuffers.clear();
  streamSessions.clear();
  pendingStopEnvelopesByMessage.clear();
  recentSeqByChat.clear();
  gitRefreshTimers.forEach(clearTimeout);
  gitRefreshTimers.clear();
}

// One pending refresh per chat; re-armed for another window while `refresh` returns false.
export function scheduleGitRefresh(chatId: string, refresh: () => boolean): void {
  if (gitRefreshTimers.has(chatId)) return;
  const timer = setTimeout(() => {
    gitRefreshTimers.delete(chatId);
    if (!refresh()) scheduleGitRefresh(chatId, refresh);
  }, GIT_REFRESH_INTERVAL_MS);
  gitRefreshTimers.set(chatId, timer);
}

export function cancelGitRefresh(chatId: string): void {
  clearTimeout(gitRefreshTimers.get(chatId));
  gitRefreshTimers.delete(chatId);
}
