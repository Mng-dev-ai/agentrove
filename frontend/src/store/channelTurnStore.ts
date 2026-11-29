import { create } from 'zustand';
import { envelopeToRenderEvent } from '@/hooks/stream/envelopeTranslation';
import { useChannelStore } from '@/store/channelStore';
import type { ChannelMember } from '@/types/channel.types';
import type { AssistantStreamEvent, Message } from '@/types/chat.types';
import type { StreamEnvelope } from '@/types/stream.types';
import { StreamContentBuffer } from '@/utils/stream';

const PUBLISH_INTERVAL_MS = 150;

export interface MemberTurn {
  channelId: string;
  memberId: string;
  chatId: string;
  messageId: string;
  lastSeq: number;
  events: AssistantStreamEvent[];
  startedAt: number;
  terminal: boolean;
}

interface ChannelTurnState {
  // Keyed by member chat id; a published copy of the live turn, written at most every 150 ms.
  turns: Record<string, MemberTurn>;
  register: (channelId: string, members: readonly ChannelMember[]) => void;
  unregister: (channelId: string) => void;
  owns: (chatId: string) => boolean;
  beginRecovery: (channelId: string) => number;
  apply: (envelope: StreamEnvelope) => void;
  seed: (channelId: string, generation: number, memberId: string, message: Message | null) => void;
  settleRecovery: (channelId: string, generation: number) => void;
  drop: (chatId: string) => void;
}

interface LiveTurn {
  turn: Omit<MemberTurn, 'events'>;
  buffer: StreamContentBuffer;
  timer: ReturnType<typeof setTimeout> | null;
}

interface Recovery {
  generation: number;
  pending: Set<string>;
  held: Map<string, StreamEnvelope[]>;
}

const owners = new Map<string, { channelId: string; memberId: string }>();
const live = new Map<string, LiveTurn>();
const recoveries = new Map<string, Recovery>();
let lastGeneration = 0;

const TERMINAL_KINDS = new Set<StreamEnvelope['kind']>(['complete', 'cancelled', 'error']);

function published(entry: LiveTurn): MemberTurn {
  return { ...entry.turn, events: [...entry.buffer.getEvents()] };
}

function clearTimer(entry: LiveTurn | undefined) {
  if (entry?.timer) clearTimeout(entry.timer);
}

function channelChatIds(channelId: string): string[] {
  return [...live.values()]
    .filter((entry) => entry.turn.channelId === channelId)
    .map((entry) => entry.turn.chatId);
}

function hasSettledRow(channelId: string, messageId: string): boolean {
  const messages = useChannelStore.getState().channels[channelId]?.messages ?? {};
  return Object.values(messages).some(
    (row) => row.source_message_id === messageId && row.status !== 'streaming',
  );
}

function withoutChats(
  turns: Record<string, MemberTurn>,
  chatIds: readonly string[],
): Record<string, MemberTurn> {
  if (!chatIds.some((chatId) => chatId in turns)) return turns;
  const dropped = new Set(chatIds);
  return Object.fromEntries(Object.entries(turns).filter(([chatId]) => !dropped.has(chatId)));
}

export const useChannelTurnStore = create<ChannelTurnState>((set, get) => {
  const publish = (chatId: string) => {
    const entry = live.get(chatId);
    if (!entry) return;
    clearTimer(entry);
    entry.timer = null;
    set((state) => ({ turns: { ...state.turns, [chatId]: published(entry) } }));
  };

  const schedulePublish = (entry: LiveTurn) => {
    if (entry.timer) return;
    entry.timer = setTimeout(() => publish(entry.turn.chatId), PUBLISH_INTERVAL_MS);
  };

  const removeTurns = (chatIds: readonly string[]) => {
    for (const chatId of chatIds) {
      clearTimer(live.get(chatId));
      live.delete(chatId);
    }
    set((state) => {
      const turns = withoutChats(state.turns, chatIds);
      return turns === state.turns ? state : { turns };
    });
  };

  const open = (turn: Omit<MemberTurn, 'events'>, events: AssistantStreamEvent[]) => {
    clearTimer(live.get(turn.chatId));
    live.set(turn.chatId, { turn, buffer: new StreamContentBuffer(events), timer: null });
    publish(turn.chatId);
  };

  const extend = (entry: LiveTurn, envelope: StreamEnvelope) => {
    entry.turn = { ...entry.turn, lastSeq: envelope.seq };
    const event = envelopeToRenderEvent(envelope);
    if (event) entry.buffer.push(event);
    if (TERMINAL_KINDS.has(envelope.kind)) {
      entry.turn = { ...entry.turn, terminal: true };
      publish(entry.turn.chatId);
    } else if (event) {
      schedulePublish(entry);
    }
  };

  // Strictly after the channel's other turns so cards opened in the same millisecond keep order.
  const nextStartedAt = (channelId: string) =>
    Math.max(
      Date.now(),
      ...[...live.values()]
        .filter((entry) => entry.turn.channelId === channelId)
        .map((entry) => entry.turn.startedAt + 1),
    );

  return {
    turns: {},

    register: (channelId, members) => {
      for (const [chatId, owner] of owners) {
        if (owner.channelId === channelId) owners.delete(chatId);
      }
      for (const member of members) {
        owners.set(member.chat_id, { channelId, memberId: member.id });
      }
    },

    unregister: (channelId) => {
      for (const [chatId, owner] of owners) {
        if (owner.channelId === channelId) owners.delete(chatId);
      }
      recoveries.delete(channelId);
      removeTurns(channelChatIds(channelId));
    },

    owns: (chatId) => owners.has(chatId),

    beginRecovery: (channelId) => {
      const generation = ++lastGeneration;
      const pending = new Set(
        [...owners].filter(([, owner]) => owner.channelId === channelId).map(([chatId]) => chatId),
      );
      recoveries.set(channelId, { generation, pending, held: new Map() });
      removeTurns(channelChatIds(channelId));
      return generation;
    },

    apply: (envelope) => {
      const owner = owners.get(envelope.chatId);
      if (!owner) return;
      const entry = live.get(envelope.chatId);
      if (entry && entry.turn.messageId === envelope.messageId) {
        if (!entry.turn.terminal && envelope.seq > entry.turn.lastSeq) extend(entry, envelope);
        return;
      }
      if (envelope.kind === 'stream_started') {
        open(
          {
            channelId: owner.channelId,
            memberId: owner.memberId,
            chatId: envelope.chatId,
            messageId: envelope.messageId,
            lastSeq: envelope.seq,
            startedAt: nextStartedAt(owner.channelId),
            terminal: false,
          },
          [],
        );
        return;
      }
      const recovery = recoveries.get(owner.channelId);
      if (recovery?.pending.has(envelope.chatId)) {
        const held = recovery.held.get(envelope.chatId) ?? [];
        recovery.held.set(envelope.chatId, [...held, envelope]);
      }
    },

    seed: (channelId, generation, memberId, message) => {
      const recovery = recoveries.get(channelId);
      const chatId = [...owners].find(
        ([, owner]) => owner.channelId === channelId && owner.memberId === memberId,
      )?.[0];
      if (recovery?.generation !== generation || !chatId || !recovery.pending.has(chatId)) return;
      const held = recovery.held.get(chatId) ?? [];
      recovery.pending.delete(chatId);
      recovery.held.delete(chatId);
      if (
        live.has(chatId) ||
        message?.stream_status !== 'in_progress' ||
        hasSettledRow(channelId, message.id)
      ) {
        return;
      }
      open(
        {
          channelId,
          memberId,
          chatId,
          messageId: message.id,
          lastSeq: message.last_seq,
          startedAt: Date.parse(message.created_at),
          terminal: false,
        },
        message.content_render.events,
      );
      for (const envelope of held) get().apply(envelope);
    },

    settleRecovery: (channelId, generation) => {
      const recovery = recoveries.get(channelId);
      if (recovery?.generation !== generation) return;
      recovery.pending.clear();
      recovery.held.clear();
    },

    drop: (chatId) => removeTurns([chatId]),
  };
});

// Turns follow the activity the channel store accepted, whichever path (SSE or REST) wrote it.
function dropIdle(channelId: string, activeMemberIds: readonly string[]) {
  const active = new Set(activeMemberIds);
  const recovery = recoveries.get(channelId);
  for (const [chatId, owner] of owners) {
    if (owner.channelId !== channelId || active.has(owner.memberId)) continue;
    recovery?.pending.delete(chatId);
    recovery?.held.delete(chatId);
  }
  for (const { turn } of [...live.values()]) {
    if (turn.channelId === channelId && !active.has(turn.memberId)) {
      useChannelTurnStore.getState().drop(turn.chatId);
    }
  }
}

useChannelStore.subscribe((state, previous) => {
  if (state.activity === previous.activity) return;
  for (const [channelId, activity] of Object.entries(state.activity)) {
    if (activity !== previous.activity[channelId]) dropIdle(channelId, activity.member_ids);
  }
});
