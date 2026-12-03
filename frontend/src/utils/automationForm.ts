import {
  groupMemberRequests,
  promoteSoleMemberOverrides,
  memberDraftFrom,
  newGroupMember,
  type GroupMember,
  type MemberDraft,
  type SharedMemberSettings,
} from '@/components/channels/memberDraft';
import {
  DEFAULT_PERMISSION_MODE,
  DEFAULT_PERSONA,
  DEFAULT_THINKING_MODE,
  DEFAULT_WORKTREE,
} from '@/store/chatSettingsStore';
import { buildAgentChatFields } from '@/utils/chatRequest';
import {
  buildCronExpression,
  DEFAULT_SCHEDULE,
  parseCronExpression,
  wallClockIn,
} from '@/utils/automationSchedule';
import type { Model } from '@/types/chat.types';
import type { Persona } from '@/types/user.types';
import type {
  Automation,
  AutomationCreateRequest,
  AutomationForm,
  AutomationTarget,
} from '@/types/automation.types';

export function createDefaultForm(machineId: string): AutomationForm {
  return {
    name: '',
    prompt: '',
    workspace_id: '',
    agents: [newGroupMember('')],
    shared: {
      thinkingMode: DEFAULT_THINKING_MODE,
      persona: DEFAULT_PERSONA,
      permissionMode: DEFAULT_PERMISSION_MODE,
    },
    singleMemberChannel: false,
    schedule: { ...DEFAULT_SCHEDULE },
    originalRunAt: '',
    chatId: null,
    channelId: null,
    targetTitle: null,
    targetMissing: false,
    targetModelId: '',
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    worktree: DEFAULT_WORKTREE,
    machineId,
  };
}

// Members store full settings, so the first member's values become the shared ones and
// every other member keeps what differs as overrides.
function groupFromMembers(drafts: MemberDraft[]): {
  agents: GroupMember[];
  shared: SharedMemberSettings;
} {
  const [first] = drafts;
  const shared: SharedMemberSettings = {
    thinkingMode: first.thinkingMode,
    persona: first.persona,
    permissionMode: first.permissionMode,
  };
  const agents = drafts.map((draft) => {
    const overrides: GroupMember['overrides'] = {};
    if (draft.thinkingMode !== shared.thinkingMode) overrides.thinkingMode = draft.thinkingMode;
    if (draft.persona !== shared.persona) overrides.persona = draft.persona;
    if (draft.permissionMode !== shared.permissionMode)
      overrides.permissionMode = draft.permissionMode;
    return { key: draft.key, modelId: draft.modelId, customName: draft.customName, overrides };
  });
  return { agents, shared };
}

export function formFromAutomation(automation: Automation, machineId: string): AutomationForm {
  const group = automation.channel_members
    ? groupFromMembers(automation.channel_members.map(memberDraftFrom))
    : {
        agents: [newGroupMember(automation.model_id)],
        shared: {
          thinkingMode: automation.thinking_mode ?? '',
          persona: automation.selected_persona_name,
          permissionMode: automation.permission_mode,
        },
      };
  const schedule =
    automation.cron_expression === null
      ? {
          ...DEFAULT_SCHEDULE,
          frequency: 'once' as const,
          runAt: wallClockIn(automation.next_run_at, automation.timezone),
        }
      : parseCronExpression(automation.cron_expression);
  return {
    name: automation.name,
    prompt: automation.prompt,
    workspace_id: automation.workspace_id,
    ...group,
    singleMemberChannel: automation.channel_members?.length === 1,
    schedule,
    originalRunAt: schedule.runAt,
    chatId: automation.chat_id ?? null,
    channelId: automation.channel_id ?? null,
    targetTitle: automation.target_title ?? null,
    // Backends without target titles omit the field; only an explicit null means gone
    targetMissing:
      (automation.chat_id ?? automation.channel_id ?? null) !== null &&
      automation.target_title === null,
    targetModelId: automation.model_id,
    // Keep the zone the schedule was authored in — editing from another
    // timezone must not silently shift the automation's wall-clock time.
    timezone: automation.timezone,
    worktree: automation.worktree,
    machineId,
  };
}

export function isChannelForm(form: AutomationForm): boolean {
  return form.agents.length > 1 || form.singleMemberChannel;
}

// Every change to the agent list goes through here: a group clears the one-member-channel
// flag, and a sole agent's own settings become the shared ones.
export function withAgents(
  form: AutomationForm,
  agents: GroupMember[],
  models: Model[],
): AutomationForm {
  const { members, promoted } = promoteSoleMemberOverrides(agents, models);
  return {
    ...form,
    agents: members,
    shared: { ...form.shared, ...promoted },
    singleMemberChannel: members.length > 1 ? false : form.singleMemberChannel,
  };
}

// The agent list stays as it was, so switching back to a new thread keeps it.
export function withTarget(form: AutomationForm, target: AutomationTarget | null): AutomationForm {
  return {
    ...form,
    chatId: target?.kind === 'chat' ? target.id : null,
    channelId: target?.kind === 'channel' ? target.id : null,
    targetTitle: target?.title ?? null,
    targetMissing: false,
    targetModelId: target?.modelId ?? '',
  };
}

export function automationRequest(
  form: AutomationForm,
  models: Model[],
  personas: Persona[],
  enabled: boolean,
): AutomationCreateRequest {
  const targeted = form.chatId !== null || form.channelId !== null;
  const members =
    !targeted && isChannelForm(form)
      ? groupMemberRequests(form.agents, form.shared, models, personas).requests
      : null;
  // A channel run ignores the top-level agent fields; they follow the first member as sent,
  // so the backend's model check on create passes. A chat's model is never resolved here:
  // the dialog only reseeds it where a swap can't be silent.
  const modelId = members
    ? members[0].model_id
    : targeted
      ? form.targetModelId
      : form.agents[0].modelId;
  // Resending an unchanged instant would drop its seconds and reject a past one
  const schedule =
    form.schedule.frequency !== 'once'
      ? { cron_expression: buildCronExpression(form.schedule) }
      : form.schedule.runAt === form.originalRunAt
        ? {}
        : { run_at: form.schedule.runAt };
  // Coerce raw form settings to the model's agent, same as normal sends — a stale mode
  // from another agent family would fail at run time.
  const agentFields = buildAgentChatFields(
    modelId,
    new Map(models.map((model) => [model.model_id, model])),
    {
      permissionMode: form.shared.permissionMode,
      thinkingMode: form.shared.thinkingMode,
      worktree: form.worktree,
      // Automations don't expose a Fast mode control yet.
      fastMode: false,
      persona: form.shared.persona,
    },
    personas,
  );
  return {
    name: form.name.trim(),
    prompt: form.prompt,
    model_id: modelId,
    workspace_id: form.workspace_id,
    ...schedule,
    timezone: form.timezone,
    permission_mode: agentFields.permission_mode,
    thinking_mode: agentFields.thinking_mode || null,
    worktree: agentFields.worktree ?? false,
    selected_persona_name: agentFields.selected_persona_name,
    enabled,
    channel_members: members,
    chat_id: form.chatId,
    channel_id: form.channelId,
  };
}
