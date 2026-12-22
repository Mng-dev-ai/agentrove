import type { ToolEventPayload } from './tools.types';
import type { PermissionMode } from '@/store/chatSettingsStore';

// Fallback for backends whose /models/ predates supports_persona.
const PERSONAS_SUPPORTED_AGENTS: ReadonlySet<AgentKind> = new Set<AgentKind>([
  'claude',
  'codex',
  'grok',
  'opencode',
]);

// Fallback for backends whose /models/ predates supports_usage_updates.
const AGENTS_WITHOUT_USAGE_UPDATE: ReadonlySet<AgentKind> = new Set<AgentKind>([
  'copilot',
  'grok',
  'opencode',
]);

export interface MessageAttachment {
  id: string;
  message_id: string;
  file_url: string | File;
  file_type: 'image' | 'pdf' | 'xlsx' | 'audio' | 'video';
  filename?: string;
  created_at: string;
}

export interface Message {
  id: string;
  chat_id: string;
  content_text: string;
  content_render: {
    events: AssistantStreamEvent[];
  };
  last_seq: number;
  active_stream_id: string | null;
  stream_status: 'in_progress' | 'completed' | 'failed' | 'interrupted' | null;
  is_bot?: boolean;
  role: 'user' | 'assistant';
  model_id: string | null;
  duration_ms: number | null;
  attachments: MessageAttachment[];
  video_attachments?: MessageAttachment[];
  created_at: string;
  checkpoint_id: string | null;
  // Fetch the full render on demand.
  tool_results_omitted: boolean;
  // Client-only: the turn was ended locally, so the server may still be saving its render.
  unconfirmed_terminal?: boolean;
}

// Plan events replace the whole list (not append).
export interface PlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

export type AssistantStreamEvent =
  | { type: 'assistant_text'; text: string }
  | { type: 'app_notice'; text: string }
  | { type: 'assistant_thinking'; thinking: string }
  | { type: 'tool_started'; tool: ToolEventPayload }
  | { type: 'tool_completed'; tool: ToolEventPayload }
  | { type: 'tool_failed'; tool: ToolEventPayload }
  | { type: 'user_text'; text: string }
  | {
      type: 'user_steering';
      queued_message_id: string;
      text: string;
      attachments: MessageAttachment[];
      app_notice?: boolean;
    }
  | { type: 'plan'; data?: { entries?: PlanEntry[] } }
  | {
      type: 'system';
      data?: { context_usage?: { tokens_used: number; context_window: number } } & Record<
        string,
        unknown
      >;
    }
  | {
      type: 'permission_request';
      request_id: string;
      tool_name: string;
      tool_input: Record<string, unknown>;
      options: PermissionOption[];
    }
  | {
      type: 'elicitation_request';
      request_id: string;
      data: {
        message: string;
        tool_call_id: string | null;
        requested_schema: ElicitationSchema;
      };
    }
  | { type: 'permission_dismissed'; request_id: string }
  | { type: 'elicitation_dismissed'; request_id: string }
  | { type: 'prompt_suggestions'; suggestions: string[] };

export interface Chat {
  id: string;
  user_id: string;
  title: string;
  workspace_id: string;
  sandbox_id: string;
  created_at: string;
  updated_at: string;
  context_token_usage?: number;
  pinned_at: string | null;
  // Absent from machines without the chat_archive capability
  archived_at?: string | null;
  worktree_cwd: string | null;
  parent_chat_id: string | null;
  // Member chats belong to a channel and are only shown through it.
  channel_id: string | null;
  sub_thread_count: number;
  session_agent_kind: string | null;
  unread: boolean;
  last_model_id: string | null;
  last_permission_mode?: PermissionMode | null;
  last_thinking_mode: string | null;
  last_fast_mode?: boolean;
  last_persona_name: string | null;
  forked_from_chat_id?: string | null;
  forked_from_title?: string | null;
}

// /chat/chats/events SSE — useChatEvents (local) / useRemoteMachineSync (remote machines).
// Mirrors ChatEvent in backend/app/services/chat_events.py;
// frontend/src/test/chatEvents.json holds both sides to the same shapes.
export type ChatEvent =
  | { kind: 'chat_created'; chat: Chat }
  | {
      kind: 'stream_started';
      chat_id: string;
      parent_chat_id?: string | null;
      message_id: string;
      user_message_id?: string;
      content?: string;
      app_notice?: boolean;
      attachments: MessageAttachment[] | null;
      video_attachments?: MessageAttachment[] | null;
      model_id: string;
      thinking_mode?: string | null;
      permission_mode?: PermissionMode;
      selected_persona_name?: string;
      checkpoint_id: string | null;
    }
  | { kind: 'title_updated'; chat_id: string; title: string }
  | { kind: 'channel_created'; channel_id: string; parent_chat_id: string | null }
  | { kind: 'channel_renamed'; channel_id: string; name: string }
  | { kind: 'slash_commands_updated'; workspace_id: string; agent_kind: AgentKind }
  | { kind: 'pane_requested'; chat_id: string; channel_id: string | null; view: 'browser' }
  | { kind: 'chat_archived'; chat_id: string }
  | { kind: 'chat_unarchived'; chat_id: string }
  | {
      kind: 'message_attachment_added';
      chat_id: string;
      message_id: string;
      attachment: MessageAttachment;
    };

export interface ChatRequest {
  prompt: string;
  chat_id?: string;
  user_message_id?: string;
  model_id: string;
  attached_files?: File[];
  permission_mode: PermissionMode;
  thinking_mode?: string;
  worktree?: boolean;
  // Base branch for the worktree; only sent when worktree creates one this turn.
  base_branch?: string;
  // Codex-only; ignored by other agents on the backend.
  fast_mode?: boolean;
  selected_persona_name: string;
}

export interface ChatSearchMatch {
  message_id: string;
  role: 'user' | 'assistant';
  snippet_before: string;
  snippet_match: string;
  snippet_after: string;
  created_at: string;
}

export interface ChatSearchResult {
  chat_id: string;
  chat_title: string;
  workspace_id: string;
  workspace_name: string;
  matches: ChatSearchMatch[];
  match_count: number;
}

export interface ChannelSearchMatch {
  message_id: string;
  author: string | null;
  snippet_before: string;
  snippet_match: string;
  snippet_after: string;
  created_at: string;
}

export interface ChannelSearchResult {
  channel_id: string;
  channel_name: string;
  workspace_id: string;
  workspace_name: string;
  matches: ChannelSearchMatch[];
  match_count: number;
}

export interface ChatSearchResponse {
  results: ChatSearchResult[];
  channel_results?: ChannelSearchResult[];
  truncated: boolean;
  channel_truncated?: boolean;
}

export interface CreateChatRequest {
  title: string;
  model_id: string;
  workspace_id: string;
  parent_chat_id?: string;
}

export type AgentKind = 'antigravity' | 'claude' | 'codex' | 'copilot' | 'grok' | 'opencode';

export const AGENT_LABELS: Record<AgentKind, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
  grok: 'Grok',
  opencode: 'OpenCode',
};

export interface Model {
  model_id: string;
  name: string;
  agent_kind: AgentKind;
  context_window: number | null;
  legacy?: boolean;
  thinking_modes: string[];
  accepts_default_thinking_mode?: boolean;
  supports_fork?: boolean;
  supports_persona?: boolean;
  supports_fast_mode?: boolean;
  supports_usage_updates?: boolean;
  enabled?: boolean;
  provider?: string;
  provider_label?: string | null;
}

const CODEX_MODEL_IDS = new Set([
  'gpt-6.3-astra',
  'gpt-6.2-sol',
  'gpt-6.2-astra',
  'gpt-6.1-sol',
  'gpt-6.1-terra',
  'gpt-6-astra',
  'gpt-6-sol',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-terra',
  'gpt-5.6-luna',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.4-mini',
  'gpt-5.3-codex',
  'gpt-5.2-codex',
  'gpt-5.2',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
]);

export function getAgentKindForModelId(modelId: string | null | undefined): AgentKind {
  if (!modelId) {
    return 'claude';
  }
  if (CODEX_MODEL_IDS.has(modelId)) return 'codex';
  // Prefix convention for non-Codex providers (avoids a second static set).
  if (modelId.startsWith('antigravity:')) return 'antigravity';
  if (modelId.startsWith('copilot:')) return 'copilot';
  if (modelId.startsWith('grok:')) return 'grok';
  if (modelId.startsWith('opencode:')) return 'opencode';
  return 'claude';
}

export function resolveAgentKind(
  modelMap: ReadonlyMap<string, Model>,
  modelId: string | null | undefined,
): AgentKind {
  return modelMap.get(modelId ?? '')?.agent_kind ?? getAgentKindForModelId(modelId);
}

export function isAgentKind(value: string): value is AgentKind {
  return Object.prototype.hasOwnProperty.call(AGENT_LABELS, value);
}

export function resolveChatAgentKind(
  modelMap: ReadonlyMap<string, Model>,
  sessionAgentKind: string | null | undefined,
  modelId: string | null | undefined,
): AgentKind | null {
  if (sessionAgentKind) return isAgentKind(sessionAgentKind) ? sessionAgentKind : null;
  return modelId ? resolveAgentKind(modelMap, modelId) : null;
}

export function supportsPersona(model: Model | undefined, agentKind: AgentKind): boolean {
  return model?.supports_persona ?? PERSONAS_SUPPORTED_AGENTS.has(agentKind);
}

export function supportsFastMode(
  model: Model | undefined,
  agentKind: AgentKind | undefined,
): boolean {
  // Fallback for backends whose /models/ predates supports_fast_mode.
  return model?.supports_fast_mode ?? agentKind === 'codex';
}

export function supportsUsageUpdates(model: Model | undefined, agentKind: AgentKind): boolean {
  return model?.supports_usage_updates ?? !AGENTS_WITHOUT_USAGE_UPDATE.has(agentKind);
}

export interface ContextUsage {
  tokens_used: number;
  context_window: number;
  percentage: number;
}

export type RateLimitStatus = 'allowed' | 'allowed_warning' | 'rejected';

export interface RateLimitWindow {
  utilization: number | null;
  resets_at: number | null;
  status: RateLimitStatus;
}

export interface RateLimits {
  windows: Record<string, RateLimitWindow>;
  is_using_overage: boolean;
}

export interface PermissionOption {
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  name: string;
  option_id: string;
  permission_mode?: PermissionMode | null;
}

// Title and body the backend also pushed for the event; absent from older machines.
export interface ServerNotification {
  title: string;
  body: string;
}

export interface ToolPermissionRequest {
  request_id: string;
  tool_name: string;
  tool_input: Record<string, unknown>;
  options: PermissionOption[];
}

export interface PermissionRequest extends ToolPermissionRequest {
  // Envelope seq for dedupe on reconnect (request_id can be reused across turns).
  seq: number;
  notification?: ServerNotification;
}

// Flat JSON-schema subset the agent may ask the user to fill in. Property values
// stay `unknown` — the parser (utils/elicitationSchema) narrows the shapes it knows
// and degrades the rest to a text field.
export interface ElicitationSchema {
  type?: string;
  properties?: Record<string, unknown>;
}

export interface ElicitationRequest {
  request_id: string;
  message: string;
  tool_call_id: string | null;
  requested_schema: ElicitationSchema;
}

export interface ChatElicitationRequest extends ElicitationRequest {
  notification?: ServerNotification;
}

export type ElicitationAction = 'accept' | 'decline' | 'cancel';

export type ElicitationContent = Record<string, string | string[] | number | boolean>;

// GET /chat/chats/{id}/status — active-turn snapshot used to recover after a refresh.
export interface ChatStatusResponse {
  has_active_task: boolean;
  message_id?: string;
  stream_id?: string;
  last_seq?: number;
  // Forms still awaiting an answer, oldest first. Server truth: event replay can
  // start past the control event when parallel tool activity advanced the snapshot.
  pending_elicitations?: ElicitationRequest[];
  pending_permissions?: PermissionRequest[];
  pending_permission_ids?: string[];
}
