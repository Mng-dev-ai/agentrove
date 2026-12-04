import { useEffect, useState } from 'react';
import type { Persona } from '@/types/user.types';
import type { AutomationForm, AutomationTarget } from '@/types/automation.types';
import { Dropdown } from '@/components/ui/primitives/Dropdown/Dropdown';
import { Input } from '@/components/ui/primitives/Input/Input';
import { Label } from '@/components/ui/primitives/Label/Label';
import { Select } from '@/components/ui/primitives/Select/Select';
import { Textarea } from '@/components/ui/primitives/Textarea/Textarea';
import { FieldMessage } from '@/components/ui/primitives/FieldMessage/FieldMessage';
import { BaseModal } from '@/components/ui/shared/BaseModal/BaseModal';
import { ModalHeader } from '@/components/ui/shared/ModalHeader/ModalHeader';
import { DialogFooter } from '@/components/ui/shared/DialogFooter/DialogFooter';
import { DialogError } from '@/components/ui/shared/DialogError/DialogError';
import { LoadErrorState } from '@/components/ui/shared/LoadErrorState/LoadErrorState';
import { ModelSelector } from '@/components/chat/model-selector/ModelSelector';
import { ThreadSettings } from '@/components/layout/NewThreadModal/ThreadSettings';
import { resolveModelId, useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useWorkspacesList } from '@/hooks/queries/useWorkspaceQueries';
import { useMachineCapability } from '@/hooks/queries/useMachineQueries';
import { useTargetChannelsQuery, useTargetChatsQuery } from '@/hooks/queries/useAutomationQueries';
import { listLoadState } from '@/hooks/queries/listLoad';
import {
  groupMemberDraft,
  newGroupMember,
  patchGroupMember,
  resolveMemberNames,
  type GroupMember,
} from '@/components/channels/memberDraft';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { machineName } from '@/store/machineStore';
import { isChannelForm } from '@/utils/automationForm';
import {
  buildCronExpression,
  DEFAULT_SCHEDULE,
  describeCron,
  WEEKDAY_LABELS,
  type ScheduleForm,
  type ScheduleFrequency,
} from '@/utils/automationSchedule';
import styles from './AutomationEditDialog.module.scss';

type DeliverTo = 'new' | AutomationTarget['kind'];

interface AutomationEditDialogProps {
  isOpen: boolean;
  isEditing: boolean;
  form: AutomationForm;
  personas: Persona[];
  personasLoaded: boolean;
  machineOptions: { id: string; name: string }[];
  error: string | null;
  isSaving: boolean;
  onClose: () => void;
  onSubmit: () => void;
  onChange: <K extends keyof AutomationForm>(field: K, value: AutomationForm[K]) => void;
  onAgentsChange: (agents: GroupMember[]) => void;
  onTargetChange: (target: AutomationTarget | null) => void;
}

export function AutomationEditDialog({
  isOpen,
  isEditing,
  form,
  personas,
  personasLoaded,
  machineOptions,
  error,
  isSaving,
  onClose,
  onSubmit,
  onChange,
  onAgentsChange,
  onTargetChange,
}: AutomationEditDialogProps) {
  const { data: models = [] } = useModelsQuery({ machineId: form.machineId });
  const isLocal = form.machineId === LOCAL_MACHINE_ID;
  const workspaces = useWorkspacesList({ machineId: form.machineId });
  const machineOffline = !machineOptions.some((machine) => machine.id === form.machineId);
  const canRunOnce = useMachineCapability(form.machineId, 'automation_run_once');
  const canTarget = useMachineCapability(form.machineId, 'automation_targets');
  const [storedTarget] = useState<DeliverTo>(
    form.chatId ? 'chat' : form.channelId ? 'channel' : 'new',
  );
  const [deliverTo, setDeliverTo] = useState(storedTarget);
  // A backend that stores one kind of target may not know the other
  const offerChat = canTarget || storedTarget === 'chat';
  const offerChannel = canTarget || storedTarget === 'channel';
  const chatsQuery = useTargetChatsQuery(
    form.machineId,
    form.workspace_id,
    deliverTo === 'chat' && !!form.workspace_id,
  );
  const channelsQuery = useTargetChannelsQuery(
    form.machineId,
    form.workspace_id,
    deliverTo === 'channel' && !!form.workspace_id,
  );
  const targetOptions: AutomationTarget[] =
    deliverTo === 'chat'
      ? (chatsQuery.data?.pages ?? []).flatMap((page) =>
          page.items.flatMap((chat) =>
            // The backend refuses a chat that has never run a model
            chat.last_model_id === null
              ? []
              : [{ kind: 'chat', id: chat.id, name: chat.title, modelId: chat.last_model_id }],
          ),
        )
      : (channelsQuery.data ?? []).map((channel) => ({
          kind: 'channel',
          id: channel.id,
          name: channel.name,
          // A channel always keeps at least one member
          modelId: channel.members[0].model_id,
        }));
  const targetQuery = deliverTo === 'chat' ? chatsQuery : channelsQuery;
  const targetLoad = listLoadState([targetQuery]);
  const targetId = deliverTo === 'chat' ? form.chatId : form.channelId;
  const moreTargets = deliverTo === 'chat' && chatsQuery.hasNextPage;
  const noTargets =
    targetQuery.isSuccess && targetOptions.length === 0 && !moreTargets && !targetId;
  const targetNoun = deliverTo === 'chat' ? 'chat' : 'channel';
  const isChannel = deliverTo === 'new' && isChannelForm(form);
  const [firstAgent] = form.agents;
  const nameError = isChannel
    ? resolveMemberNames(
        form.agents.map((agent) => groupMemberDraft(agent, form.shared)),
        models,
      ).find((memberName) => memberName.error)
    : undefined;
  const machines = machineOffline
    ? [...machineOptions, { id: form.machineId, name: `${machineName(form.machineId)} (offline)` }]
    : machineOptions;

  // Seed a chat's model when missing/left registry. Effect (onChange writes parent state).
  // Never reseed remote edits — registry lag would silently swap the model on save.
  useEffect(() => {
    if (deliverTo !== 'new' || isChannel || (isEditing && !isLocal)) return;
    if (models.length === 0) return;
    const next = resolveModelId(models, firstAgent.modelId);
    if (next !== firstAgent.modelId) {
      onAgentsChange([patchGroupMember(firstAgent, { modelId: next })]);
    }
  }, [models, firstAgent, deliverTo, isChannel, isLocal, isEditing, onAgentsChange]);

  // Workspace only exists on one machine; re-seed on machine change. No remote-edit
  // guard — workspaces come from the owning machine, so missing id means deleted.
  useEffect(() => {
    if (workspaces.length > 0 && !workspaces.some((w) => w.id === form.workspace_id)) {
      onChange('workspace_id', workspaces[0].id);
    }
  }, [workspaces, form.workspace_id, onChange]);

  const agentsHint =
    form.agents.length > 1
      ? `Each run starts a new group thread with these ${form.agents.length} agents.`
      : form.singleMemberChannel
        ? 'Each run starts a new group thread with this agent.'
        : 'Each run starts a new thread with this agent. Add more for a group thread.';

  const { schedule } = form;
  const setSchedule = (patch: Partial<ScheduleForm>) =>
    onChange('schedule', { ...schedule, ...patch });
  const once = schedule.frequency === 'once';

  const canSave =
    !!form.name.trim() &&
    !!form.prompt.trim() &&
    (deliverTo === 'new' ? !!firstAgent.modelId : !!targetId && !form.targetMissing) &&
    !!form.workspace_id &&
    (schedule.frequency !== 'custom' || !!schedule.cron.trim()) &&
    (!once || !!schedule.runAt) &&
    !nameError &&
    !machineOffline &&
    personasLoaded;

  return (
    <BaseModal isOpen={isOpen} onClose={onClose} size="sm" className={styles.dialog}>
      <ModalHeader title={isEditing ? 'Edit automation' : 'Add automation'} onClose={onClose} />
      <div className={styles.body}>
        <DialogError
          error={error ?? (machineOffline ? "This automation's machine is offline" : null)}
          className={styles.error}
        />

        <div className={styles.fields}>
          <div>
            <Label className={styles.label}>Name</Label>
            <Input
              value={form.name}
              onChange={(e) => onChange('name', e.target.value)}
              placeholder="Check Gmail"
              className={styles.input}
            />
          </div>

          <div>
            <Label className={styles.label}>Workspace</Label>
            <div className={styles.row}>
              {machines.length > 1 && (
                <Select
                  value={form.machineId}
                  onChange={(e) => {
                    onChange('machineId', e.target.value);
                    onChange('workspace_id', '');
                    // The new machine may not run one-time schedules
                    if (once)
                      onChange('schedule', { ...schedule, frequency: DEFAULT_SCHEDULE.frequency });
                    setDeliverTo('new');
                    onTargetChange(null);
                    // Models are per machine: start over from its default single agent
                    onAgentsChange([newGroupMember('')]);
                  }}
                  className={styles.select}
                  aria-label="Machine"
                  // An automation is stored on the machine that runs it, so the
                  // location can't move after creation.
                  disabled={isEditing}
                >
                  {machines.map((machine) => (
                    <option
                      key={machine.id}
                      value={machine.id}
                      disabled={machineOffline && machine.id === form.machineId}
                    >
                      {machine.name}
                    </option>
                  ))}
                </Select>
              )}
              <Select
                value={form.workspace_id}
                onChange={(e) => {
                  onChange('workspace_id', e.target.value);
                  onTargetChange(null);
                }}
                className={styles.select}
              >
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </div>
            {workspaces.length === 0 && (
              <p className={styles.hint}>No workspaces available on this machine yet.</p>
            )}
          </div>

          {(offerChat || offerChannel) && (
            <div>
              <Label className={styles.label}>Deliver to</Label>
              <div className={styles.row}>
                <div className={styles['select-w36']}>
                  <Select
                    value={deliverTo}
                    onChange={(e) => {
                      setDeliverTo(e.target.value as DeliverTo);
                      onTargetChange(null);
                    }}
                    className={styles.select}
                  >
                    <option value="new">New thread</option>
                    {offerChat && <option value="chat">Existing chat</option>}
                    {offerChannel && <option value="channel">Existing channel</option>}
                  </Select>
                </div>
                {deliverTo !== 'new' && !noTargets && (
                  <div className={styles['target-picker']}>
                    <Dropdown
                      value={{
                        kind: deliverTo,
                        id: targetId ?? '',
                        name:
                          form.targetTitle ??
                          (form.targetMissing
                            ? 'Target missing'
                            : targetId
                              ? `Current ${targetNoun}`
                              : `Choose a ${targetNoun}`),
                        modelId: '',
                      }}
                      items={targetOptions}
                      getItemKey={(target) => target.id}
                      getItemLabel={(target) => target.name}
                      onSelect={onTargetChange}
                      disabled={targetQuery.isLoading || targetLoad.loadFailed}
                      triggerVariant="field"
                      width="100%"
                      // Schedule and Prompt below always leave this much room above the footer
                      maxHeight="var(--space-64)"
                      dropdownPosition="auto"
                      searchable={targetOptions.length >= 6}
                      searchPlaceholder="Filter..."
                      selectionStyle="background"
                      ariaLabel={deliverTo === 'chat' ? 'Chat' : 'Channel'}
                      onEndReached={
                        moreTargets && !chatsQuery.isFetchNextPageError
                          ? chatsQuery.fetchNextPage
                          : undefined
                      }
                      isLoadingMore={chatsQuery.isFetchingNextPage}
                      renderFooter={
                        moreTargets && chatsQuery.isFetchNextPageError
                          ? () => (
                              <div className={styles['picker-footer']}>
                                <LoadErrorState
                                  variant="inline"
                                  message="Couldn't load more chats."
                                  load={{
                                    loadFailed: true,
                                    isRetrying: chatsQuery.isFetchingNextPage,
                                    retry: chatsQuery.fetchNextPage,
                                  }}
                                />
                              </div>
                            )
                          : undefined
                      }
                    />
                  </div>
                )}
              </div>
              {deliverTo !== 'new' &&
                (targetLoad.loadFailed ? (
                  <LoadErrorState
                    variant="inline"
                    message={`Couldn't load ${targetNoun}s.`}
                    load={targetLoad}
                  />
                ) : (
                  <p className={styles.hint}>
                    {targetQuery.isLoading
                      ? `Loading ${targetNoun}s…`
                      : noTargets
                        ? `No ${targetNoun}s in this workspace yet.`
                        : form.targetMissing
                          ? `This ${targetNoun} no longer exists. Choose another.`
                          : deliverTo === 'chat'
                            ? "Uses the chat's own model and settings."
                            : 'Members use their own settings.'}
                  </p>
                ))}
            </div>
          )}

          {deliverTo === 'new' && (
            <div>
              <Label className={styles.label}>Agents</Label>
              <div className={styles.agents}>
                <ModelSelector
                  machineId={form.machineId}
                  selectedModelId={firstAgent.modelId}
                  onModelChange={(modelId) =>
                    onAgentsChange([patchGroupMember(firstAgent, { modelId })])
                  }
                  // Schedule and Prompt below always leave this much room above the footer
                  dropdownMaxHeight="var(--space-80)"
                  dropdownPosition="auto"
                  compact={false}
                  variant="field"
                  agents={{
                    modelIds: form.agents.map((agent) => agent.modelId),
                    onAdd: (modelId) => onAgentsChange([...form.agents, newGroupMember(modelId)]),
                    onRemove: (modelId) => {
                      const index = form.agents.map((agent) => agent.modelId).lastIndexOf(modelId);
                      if (form.agents.length > 1)
                        onAgentsChange(form.agents.filter((_, i) => i !== index));
                    },
                  }}
                />
                <ThreadSettings
                  machineId={form.machineId}
                  members={form.agents}
                  channel={isChannel}
                  shared={form.shared}
                  personas={personas}
                  disabled={false}
                  variant="field"
                  onChange={onAgentsChange}
                  onSharedChange={(patch) => onChange('shared', { ...form.shared, ...patch })}
                />
              </div>
              {nameError ? (
                <FieldMessage variant="error" className={styles.hint}>
                  {nameError.name}: {nameError.error}
                </FieldMessage>
              ) : (
                <p className={styles.hint}>{agentsHint}</p>
              )}
            </div>
          )}

          {deliverTo === 'new' && (
            <div>
              <Label className={styles.label}>Worktree</Label>
              <div className={styles['select-w36']}>
                <Select
                  value={form.worktree ? 'on' : 'off'}
                  onChange={(e) => onChange('worktree', e.target.value === 'on')}
                  className={styles.select}
                >
                  <option value="off">No worktree</option>
                  <option value="on">Worktree</option>
                </Select>
              </div>
            </div>
          )}

          <div>
            <Label className={styles.label}>Schedule</Label>
            <div className={styles['control-row']}>
              {/* Width on a wrapper, not the Select — its chevron is positioned
                  against the primitive's own w-full container */}
              <div className={styles['select-w36']}>
                <Select
                  value={schedule.frequency}
                  onChange={(e) => setSchedule({ frequency: e.target.value as ScheduleFrequency })}
                  className={styles.select}
                >
                  {(canRunOnce || form.originalRunAt !== '') && <option value="once">Once</option>}
                  <option value="hourly">Hourly interval</option>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="custom">Custom (cron)</option>
                </Select>
              </div>
              {once && (
                <Input
                  type="datetime-local"
                  value={schedule.runAt}
                  onChange={(e) => setSchedule({ runAt: e.target.value })}
                  aria-label="Run at"
                  className={styles['datetime-input']}
                />
              )}
              {schedule.frequency === 'hourly' && (
                <div className={styles['inline-field']}>
                  every
                  <Input
                    type="number"
                    min={1}
                    max={23}
                    value={schedule.everyHours}
                    onChange={(e) =>
                      // Cron's hour field only spans 0-23 — a */N step ≥ 24 silently
                      // collapses to "daily at midnight", so clamp below that.
                      setSchedule({
                        everyHours: Math.min(23, Math.max(1, Number(e.target.value) || 1)),
                      })
                    }
                    className={styles['num-input']}
                  />
                  hours
                </div>
              )}
              {schedule.frequency === 'weekly' && (
                <div className={styles['select-w32']}>
                  <Select
                    value={schedule.dayOfWeek}
                    onChange={(e) => setSchedule({ dayOfWeek: Number(e.target.value) })}
                    className={styles.select}
                  >
                    {WEEKDAY_LABELS.map((label, day) => (
                      <option key={label} value={day}>
                        {label}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              {schedule.frequency === 'monthly' && (
                <div className={styles['inline-field']}>
                  day
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    value={schedule.dayOfMonth}
                    onChange={(e) => setSchedule({ dayOfMonth: Number(e.target.value) || 1 })}
                    className={styles['num-input']}
                  />
                </div>
              )}
              {(schedule.frequency === 'daily' ||
                schedule.frequency === 'weekly' ||
                schedule.frequency === 'monthly') && (
                <div className={styles['inline-field']}>
                  at
                  <Input
                    type="time"
                    value={schedule.time}
                    onChange={(e) => setSchedule({ time: e.target.value })}
                    className={styles['time-input']}
                  />
                </div>
              )}
              {schedule.frequency === 'custom' && (
                <Input
                  value={schedule.cron}
                  onChange={(e) => setSchedule({ cron: e.target.value })}
                  placeholder="0 */6 * * *"
                  className={styles['cron-input']}
                />
              )}
            </div>
            <p className={styles.hint}>
              {once
                ? `Runs once in ${form.timezone}, then is removed`
                : `${describeCron(buildCronExpression(schedule))} · ${form.timezone}`}
            </p>
          </div>

          <div>
            <Label className={styles.label}>Prompt</Label>
            <Textarea
              value={form.prompt}
              onChange={(e) => onChange('prompt', e.target.value)}
              placeholder="Check my Gmail inbox and summarize anything that needs a reply."
              className={styles['prompt-textarea']}
              rows={5}
            />
          </div>
        </div>
      </div>
      <DialogFooter
        onCancel={onClose}
        onSave={onSubmit}
        saveLabel={isEditing ? 'Update' : 'Add automation'}
        disabled={!canSave || isSaving}
      />
    </BaseModal>
  );
}
