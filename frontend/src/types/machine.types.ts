export const LOCAL_MACHINE_ID = 'local';

export interface MachineQueryOptions {
  enabled?: boolean;
  machineId?: string;
}

export interface MachinePairing {
  instanceId: string;
  deviceId: string;
  pairedAt: string;
}

export interface Machine {
  id: string;
  name: string;
  url: string;
  pairing: MachinePairing | null;
}

export type MachineConnection =
  | { status: 'checking' }
  | { status: 'online' }
  | { status: 'offline' }
  | { status: 'session_revoked' }
  | { status: 'origin_blocked' }
  | { status: 'different_server' };

export type MachineStatus = MachineConnection['status'];

export interface PairedDevice {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  current: boolean;
}

// frontend/src/test/machineCapabilities.json holds both sides to the same names.
export type MachineCapability =
  | 'workspace_browser'
  | 'channel_member_turn'
  | 'automation_run_once'
  | 'automation_targets'
  | 'chat_archive'
  | 'chat_auto_archive'
  | 'provider_toggles'
  | 'outside_files'
  | 'video_attachments'
  | 'send_ids';

export interface InstanceInfo {
  instance_id: string;
  max_upload_size?: number;
  max_video_size?: number;
  allowed_file_types?: string[];
  capabilities?: string[];
}

export interface UploadLimits {
  maxUploadSize: number;
  allowedFileTypes: readonly string[];
  maxVideoSize: number | null;
}

export interface PairingLink {
  secret: string;
  expires_at: string;
}
