import type { PermissionMode } from '@/store/chatSettingsStore';
import type {
  ElicitationRequest,
  MessageAttachment,
  ToolPermissionRequest,
} from '@/types/chat.types';

export interface ChannelMember {
  id: string;
  chat_id: string;
  model_id: string;
  display_name: string;
  persona: string | null;
  thinking_mode: string | null;
  permission_mode: PermissionMode;
}

export interface Channel {
  id: string;
  workspace_id: string;
  name: string;
  worktree: boolean;
  branch: string | null;
  created_at: string;
  updated_at: string;
  unread?: boolean;
  pinned_at?: string | null;
  members: ChannelMember[];
  former_members?: ChannelMember[];
  // Member chat that owns the shared sandbox/worktree; backs the channel's workspace views.
  anchor_chat_id: string;
  // Chat that created the channel; absent from older backends, which means unlinked.
  parent_chat_id?: string | null;
  activity: ChannelMemberActivity;
}

export interface ChannelMemberCreateRequest {
  model_id: string;
  persona?: string | null;
  thinking_mode?: string | null;
  permission_mode?: PermissionMode;
  display_name?: string;
}

export type ChannelMemberUpdateRequest = Partial<ChannelMemberCreateRequest>;

export interface ChannelCreateRequest {
  workspace_id: string;
  name: string;
  worktree: boolean;
  branch: string | null;
  members: ChannelMemberCreateRequest[];
}

export type ChannelMessageStatus = 'streaming' | 'completed' | 'cancelled' | 'deleted';

export interface ChannelMessage {
  id: string;
  channel_id: string;
  seq: number;
  version: number;
  author_type: 'user' | 'agent';
  member_id: string | null;
  // The member chat's assistant message; null for user rows, absent from older backends.
  source_message_id?: string | null;
  content: string;
  status: ChannelMessageStatus;
  // Member ids the message is addressed to; null broadcasts to every member.
  audience: string[] | null;
  attachments: MessageAttachment[];
  video_attachments?: MessageAttachment[];
  tool_call_count: number;
  // Absent from backends that predate the field.
  has_render_ui?: boolean;
  has_thinking?: boolean;
  duration_ms: number | null;
  created_at: string;
}

export interface ChannelPermissionRequest {
  member_id: string;
  chat_id: string;
  request: ToolPermissionRequest;
}

export interface ChannelElicitationRequest {
  member_id: string;
  chat_id: string;
  request: ElicitationRequest;
}

export interface ChannelMemberActivity {
  epoch: string;
  version: number;
  member_ids: string[];
  waiting_member_ids: string[];
  elicitations?: ChannelElicitationRequest[];
  retrying_member_ids: string[];
  member_errors?: Record<string, string>;
  unavailable_members?: Record<string, string>;
}

export interface ChannelCompletion {
  title: string;
  body: string;
}

interface ChannelEnvelopeBase<K extends string, P> {
  channelId: string;
  kind: K;
  payload: P;
}

// Mirrors ChannelEnvelopeKind in backend/app/services/channels/publisher.py;
// frontend/src/test/channelEnvelopes.json holds both sides to the same shapes.
export type ChannelEnvelope =
  | ChannelEnvelopeBase<'channel_message', { message: ChannelMessage }>
  | ChannelEnvelopeBase<'channel_permission_request', ChannelPermissionRequest>
  | ChannelEnvelopeBase<'channel_permission_resolved', { member_id: string; request_id: string }>
  | ChannelEnvelopeBase<
      'channel_member_activity',
      ChannelMemberActivity & { completed?: ChannelCompletion; asked?: ChannelCompletion }
    >
  | ChannelEnvelopeBase<'channel_queue_sent', { id: string }>;

export function isChannelEnvelope(value: unknown): value is ChannelEnvelope {
  return typeof value === 'object' && value !== null && 'channelId' in value;
}
