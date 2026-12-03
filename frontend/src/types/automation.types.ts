import type { PermissionMode } from '@/store/chatSettingsStore';
import type { ScheduleForm } from '@/utils/automationSchedule';
import type { ChannelMemberCreateRequest } from '@/types/channel.types';
import type { GroupMember, SharedMemberSettings } from '@/components/channels/memberDraft';

export interface AutomationChannelMember {
  model_id: string;
  display_name: string | null;
  permission_mode: PermissionMode | null;
  persona: string | null;
  thinking_mode: string | null;
}

export interface Automation {
  id: string;
  user_id: string;
  workspace_id: string;
  channel_members?: AutomationChannelMember[] | null;
  chat_id?: string | null;
  channel_id?: string | null;
  // Null when the target chat or channel is gone
  target_title?: string | null;
  name: string;
  prompt: string;
  model_id: string;
  // Null for a one-time automation, which fires once at next_run_at
  cron_expression: string | null;
  timezone: string;
  permission_mode: PermissionMode;
  thinking_mode: string | null;
  worktree: boolean;
  selected_persona_name: string;
  enabled: boolean;
  next_run_at: string;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationCreateRequest {
  name: string;
  prompt: string;
  model_id: string;
  workspace_id: string;
  channel_members: ChannelMemberCreateRequest[] | null;
  chat_id?: string | null;
  channel_id?: string | null;
  cron_expression?: string;
  // Naive wall-clock time, resolved in timezone
  run_at?: string;
  timezone: string;
  permission_mode: PermissionMode;
  thinking_mode: string | null;
  worktree: boolean;
  selected_persona_name: string;
  enabled: boolean;
}

export interface AutomationRunResponse {
  chat_id?: string | null;
  channel_id?: string | null;
  // Absent from backends without existing targets, which always start a new thread
  status?: 'started' | 'queued' | 'already_pending';
}

export type AutomationUpdateRequest = Partial<AutomationCreateRequest>;

export interface AutomationTarget {
  kind: 'chat' | 'channel';
  id: string;
  // Dropdown search matches items by name
  name: string;
  modelId: string;
}

// Inputbar settings an automation replays; shared edit-dialog form shape. One agent is a
// chat automation, several a channel automation.
export interface AutomationForm {
  name: string;
  prompt: string;
  workspace_id: string;
  agents: GroupMember[];
  shared: SharedMemberSettings;
  // A stored channel automation with one member stays a channel while it has one agent
  singleMemberChannel: boolean;
  schedule: ScheduleForm;
  // The stored one-time instant as loaded; an unchanged one isn't resent
  originalRunAt: string;
  chatId: string | null;
  channelId: string | null;
  // Null when unknown: the target is gone, or the backend doesn't send titles
  targetTitle: string | null;
  targetMissing: boolean;
  // Snapshot model_id sent for an existing target, which runs with its own settings
  targetModelId: string;
  timezone: string;
  worktree: boolean;
  machineId: string;
}
