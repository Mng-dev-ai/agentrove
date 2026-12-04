import type { PermissionMode } from '@/store/chatSettingsStore';

export interface User {
  id: string;
  email: string;
  username: string;
  is_verified: boolean;
  email_verification_required: boolean;
}

export interface AuthResponse {
  access_token: string;
  refresh_token: string;
  token_type: string;
}

export interface CustomEnvVar {
  key: string;
  value: string;
  [key: string]: unknown;
}

export interface Persona {
  name: string;
  content: string;
}

export interface PersonaForm extends Persona {
  machineId: string;
}

export interface EnvVarForm extends CustomEnvVar {
  machineId: string;
}

// Post-stream button: runs `command` on `model_id` in a new sub-thread.
export interface StreamAction {
  label: string;
  enabled: boolean;
  model_id: string;
  command: string;
  persona_name: string;
  permission_mode: PermissionMode;
  thinking_mode: string;
}

export interface StreamActionForm extends StreamAction {
  machineId: string;
}

export type SandboxProviderType = 'docker' | 'host';

export interface UserSettings {
  id: string;
  user_id: string;
  github_personal_access_token: string | null;
  custom_instructions: string | null;
  custom_env_vars: CustomEnvVar[] | null;
  personas: Persona[] | null;
  stream_actions: StreamAction[] | null;
  notifications_enabled: boolean;
  notify_permission_requests: boolean;
  notify_questions: boolean;
  notify_completions: boolean;
  notify_inbox_messages: boolean;
  notify_sub_threads: boolean;
  auto_steer_queued_messages: boolean;
  // Absent from machines without the chat_auto_archive capability
  auto_archive_idle_days?: number | null;
  disabled_providers?: string[];
  title_model_id: string;
  created_at: string;
  updated_at: string;
  settings_version?: number;
}

export type NotifyEventSetting =
  | 'notify_permission_requests'
  | 'notify_questions'
  | 'notify_completions';

export type NotifySetting = NotifyEventSetting | 'notify_inbox_messages' | 'notify_sub_threads';

export type UserSettingsUpdate = Partial<
  Omit<UserSettings, 'id' | 'user_id' | 'created_at' | 'updated_at' | 'settings_version'>
> & { expected_version?: number };
