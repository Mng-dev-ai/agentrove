import { useChatSettingsStore } from '@/store/chatSettingsStore';
import { useDiffCommentsStore } from '@/store/diffCommentsStore';
import { useDiffReviewStore } from '@/store/diffReviewStore';
import { useDraftStore } from '@/store/draftStore';
import {
  channelMachineId,
  chatMachineId,
  forgetChannelOrigin,
  forgetChatOrigins,
  forgetSandboxOrigin,
  sandboxMachineId,
} from '@/store/machineOrigin';
import { useChannelQueueStore, useMessageQueueStore } from '@/store/messageQueueStore';
import { useModelStore } from '@/store/modelStore';
import { useUIStore } from '@/store/uiStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { dropSavedChats } from '@/utils/savedChats';
import { LANDING_TERMINAL_SCOPE_PREFIX } from '@/utils/terminal';

interface ChannelChats {
  id: string;
  anchor_chat_id: string;
  members: { chat_id: string }[];
  former_members?: { chat_id: string }[];
}

function channelChatIds(channel: ChannelChats): string[] {
  return [
    channel.id,
    channel.anchor_chat_id,
    ...[...channel.members, ...(channel.former_members ?? [])].map((member) => member.chat_id),
  ];
}

function forgetChats(isForgotten: (chatId: string) => boolean): void {
  useUIStore.getState().cleanupChats(isForgotten);
  useChatSettingsStore.getState().cleanupChats(isForgotten);
  useModelStore.getState().cleanupChats(isForgotten);
  useMessageQueueStore.getState().cleanupChats(isForgotten);
  useDraftStore.getState().cleanupChats(isForgotten);
  dropSavedChats(isForgotten);
  // Last: a machine-scoped isForgotten reads the origins this removes.
  forgetChatOrigins(isForgotten);
}

// Per-chat state is keyed by chat id, channel id (workspace layout) or landing terminal scope.
function ownerMachineId(scope: string): string {
  if (scope.startsWith(LANDING_TERMINAL_SCOPE_PREFIX)) {
    return sandboxMachineId(scope.slice(LANDING_TERMINAL_SCOPE_PREFIX.length));
  }
  const machineId = chatMachineId(scope);
  return machineId === LOCAL_MACHINE_ID ? channelMachineId(scope) : machineId;
}

export function forgetChat(chatId: string): void {
  forgetChats((id) => id === chatId);
}

export function forgetChannel(channel: ChannelChats | string): void {
  const channelId = typeof channel === 'string' ? channel : channel.id;
  const forgottenIds = new Set(typeof channel === 'string' ? [channel] : channelChatIds(channel));
  forgetChats((id) => forgottenIds.has(id));
  useChannelQueueStore.getState().cleanupChats((id) => id === channelId);
  forgetChannelOrigin(channelId);
}

// A machine wipe keeps channels and their member chats.
export function forgetChatsForMachine(machineId: string, survivingChannels: ChannelChats[]): void {
  const survivingIds = new Set(survivingChannels.flatMap(channelChatIds));
  forgetChats((id) => !survivingIds.has(id) && ownerMachineId(id) === machineId);
}

// The server deletes every chat, channel and worktree of the workspace with its sandbox.
export function forgetWorkspace(
  sandboxId: string,
  chatIds: Iterable<string>,
  channels: ChannelChats[],
): void {
  const channelIds = new Set(channels.map((channel) => channel.id));
  const forgottenIds = new Set([
    ...chatIds,
    ...channels.flatMap(channelChatIds),
    `${LANDING_TERMINAL_SCOPE_PREFIX}${sandboxId}`,
  ]);
  forgetChats((id) => forgottenIds.has(id));
  useChannelQueueStore.getState().cleanupChats((id) => channelIds.has(id));
  for (const channelId of channelIds) forgetChannelOrigin(channelId);
  useDiffReviewStore.getState().forgetSandbox(sandboxId);
  useDiffCommentsStore.getState().forgetSandbox(sandboxId);
  forgetSandboxOrigin(sandboxId);
}
