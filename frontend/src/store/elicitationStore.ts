import { create } from 'zustand';
import type { ElicitationRequest } from '@/types/chat.types';
import { reconcilePendingRequests } from '@/store/pendingRequestQueue';

interface ElicitationState {
  // FIFO per chat — MCP-server elicitations are not serialized, so a single slot
  // would drop earlier forms and leave their agent requests blocked forever.
  pendingRequests: Map<string, ElicitationRequest[]>;
  enqueueElicitationRequest: (chatId: string, request: ElicitationRequest) => boolean;
  resolveElicitationRequest: (chatId: string, requestId: string) => void;
  clearElicitationRequests: (chatId: string) => void;
  // Server truth from GET /chats/{id}/status — event replay can miss pending forms.
  reconcileElicitationRequests: (
    chatId: string,
    requests: ElicitationRequest[],
    knownIds: Set<string>,
  ) => void;
}

function writeQueue(
  requests: Map<string, ElicitationRequest[]>,
  chatId: string,
  queue: ElicitationRequest[],
): Map<string, ElicitationRequest[]> {
  const next = new Map(requests);
  if (queue.length === 0) {
    next.delete(chatId);
  } else {
    next.set(chatId, queue);
  }
  return next;
}

export const useElicitationStore = create<ElicitationState>((set, get) => ({
  pendingRequests: new Map<string, ElicitationRequest[]>(),

  enqueueElicitationRequest: (chatId: string, request: ElicitationRequest) => {
    const queue = get().pendingRequests.get(chatId) ?? [];
    // Dedupe SSE replays — re-adding the displayed form would drop typed answers.
    if (queue.some((r) => r.request_id === request.request_id)) return false;
    set({ pendingRequests: writeQueue(get().pendingRequests, chatId, [...queue, request]) });
    return true;
  },

  resolveElicitationRequest: (chatId: string, requestId: string) => {
    set((state) => {
      const queue = state.pendingRequests.get(chatId);
      if (!queue) return state;
      const nextQueue = queue.filter((r) => r.request_id !== requestId);
      if (nextQueue.length === queue.length) return state;
      return { pendingRequests: writeQueue(state.pendingRequests, chatId, nextQueue) };
    });
  },

  clearElicitationRequests: (chatId: string) => {
    set((state) => {
      if (!state.pendingRequests.has(chatId)) return state;
      return { pendingRequests: writeQueue(state.pendingRequests, chatId, []) };
    });
  },

  reconcileElicitationRequests: (
    chatId: string,
    requests: ElicitationRequest[],
    knownIds: Set<string>,
  ) => {
    set((state) => {
      const queue = state.pendingRequests.get(chatId) ?? [];
      const nextQueue = reconcilePendingRequests(queue, requests, knownIds);
      if (nextQueue === queue) return state;
      return { pendingRequests: writeQueue(state.pendingRequests, chatId, nextQueue) };
    });
  },
}));
