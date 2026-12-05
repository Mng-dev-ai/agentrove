import { useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';
import { useDraftField } from '@/hooks/useDraftField';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Label } from '@/components/ui/primitives/Label/Label';
import { Select } from '@/components/ui/primitives/Select/Select';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { Switch } from '@/components/ui/primitives/Switch/Switch';
import { LoadErrorState } from '@/components/ui/shared/LoadErrorState/LoadErrorState';
import { SectionCard, SettingRow } from '@/components/settings/SettingsCard/SettingsCard';
import type { ApiFieldKey, GeneralSecretFieldConfig } from '@/types/settings.types';
import type { UserSettings, UserSettingsUpdate } from '@/types/user.types';
import { SecretInput } from '@/components/settings/inputs/SecretInput/SecretInput';
import { ModelSelector } from '@/components/chat/model-selector/ModelSelector';
import { useDefaultMachineId } from '@/hooks/useMachineFilter';
import { listLoadState } from '@/hooks/queries/listLoad';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useMachineCapability } from '@/hooks/queries/useMachineQueries';
import { useSettingsQuery, useUpdateSettingsMutation } from '@/hooks/queries/useSettingsQueries';
import {
  LOCAL_MACHINE_NAME,
  useMachineStore,
  useOnlineRemoteMachineIds,
} from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import styles from './GeneralSettingsTab.module.scss';

const AUTO_ARCHIVE_IDLE_DAYS = [7, 14, 30, 90];

interface MachineSettingsHandlers {
  onPersistSecret: (field: ApiFieldKey, value: string) => void;
  onAutoSteerQueuedMessagesChange: (enabled: boolean) => void;
  onTitleModelChange: (modelId: string) => void;
  onAutoArchiveIdleDaysChange: (days: number | null) => void;
}

interface GeneralSettingsTabProps extends MachineSettingsHandlers {
  fields: GeneralSecretFieldConfig[];
  settings: UserSettings;
  onDeleteAllChats: () => void;
}

interface MachineSettingsCardsProps extends MachineSettingsHandlers {
  machineId: string;
  fields: GeneralSecretFieldConfig[];
  settings: UserSettings;
}

function SecretField({
  field,
  savedValue,
  onPersist,
}: {
  field: GeneralSecretFieldConfig;
  savedValue: string;
  onPersist: (field: ApiFieldKey, value: string) => void;
}) {
  const { draft, setDraft, handleBlur } = useDraftField(savedValue, (v) => onPersist(field.key, v));
  const [isVisible, setIsVisible] = useState(false);

  return (
    <div className={styles.row}>
      <h3 className={styles['setting-title']}>{field.label}</h3>
      <p className={styles['field-desc']}>{field.description}</p>
      <SecretInput
        value={draft}
        placeholder={field.placeholder}
        isVisible={isVisible}
        onChange={setDraft}
        onBlur={handleBlur}
        onToggleVisibility={() => setIsVisible((visible) => !visible)}
        helperText={field.helperText}
      />
    </div>
  );
}

function MachineSettingsCards({
  machineId,
  fields,
  settings,
  onPersistSecret,
  onAutoSteerQueuedMessagesChange,
  onTitleModelChange,
  onAutoArchiveIdleDaysChange,
}: MachineSettingsCardsProps) {
  const canAutoArchive = useMachineCapability(machineId, 'chat_auto_archive') === true;
  const autoArchiveIdleDays = settings.auto_archive_idle_days ?? null;
  // A value set through the API outside the presets still shows as itself
  const autoArchiveOptions =
    autoArchiveIdleDays === null || AUTO_ARCHIVE_IDLE_DAYS.includes(autoArchiveIdleDays)
      ? AUTO_ARCHIVE_IDLE_DAYS
      : [...AUTO_ARCHIVE_IDLE_DAYS, autoArchiveIdleDays].sort((a, b) => a - b);

  return (
    <>
      <SectionCard title="API Keys & Authentication">
        {fields.map((field) => (
          <SecretField
            key={`${machineId}:${field.key}`}
            field={field}
            savedValue={settings[field.key] ?? ''}
            onPersist={onPersistSecret}
          />
        ))}
      </SectionCard>

      <SectionCard title="Preferences">
        <SettingRow
          title="Auto-steer queued messages"
          desc="Send messages typed while agents are working immediately instead of queuing them until they finish."
        >
          <Switch
            checked={settings.auto_steer_queued_messages}
            onCheckedChange={onAutoSteerQueuedMessagesChange}
            aria-label="Auto-steer queued messages"
          />
        </SettingRow>
        <SettingRow title="Title Generation Model" desc="Model used to generate chat titles.">
          <ModelSelector
            machineId={machineId}
            selectedModelId={settings.title_model_id}
            onModelChange={onTitleModelChange}
            compact={false}
            dropdownAlign="right"
          />
        </SettingRow>
        {canAutoArchive && (
          <SettingRow
            title="Auto-archive idle chats"
            desc="Move chats with no activity for this long to Archived. Pinned, unread and running chats are kept. A new message brings a chat back."
          >
            <div className={styles['auto-archive-select']}>
              <Select
                value={autoArchiveIdleDays ?? ''}
                onChange={(e) =>
                  onAutoArchiveIdleDaysChange(e.target.value ? Number(e.target.value) : null)
                }
                aria-label="Auto-archive idle chats"
                className={styles['auto-archive-select-input']}
              >
                <option value="">Off</option>
                {autoArchiveOptions.map((days) => (
                  <option key={days} value={days}>
                    {days === 1 ? '1 day' : `${days} days`}
                  </option>
                ))}
              </Select>
            </div>
          </SettingRow>
        )}
      </SectionCard>
    </>
  );
}

export function GeneralSettingsTab({
  fields,
  settings,
  onDeleteAllChats,
  ...localHandlers
}: GeneralSettingsTabProps) {
  const remoteIds = useOnlineRemoteMachineIds();
  const machines = useMachineStore((state) => state.machines);
  const machineOptions = useMemo(
    () => [
      { id: LOCAL_MACHINE_ID, name: LOCAL_MACHINE_NAME },
      ...remoteIds.map((id) => ({
        id,
        name: machines.find((machine) => machine.id === id)?.name ?? 'Machine',
      })),
    ],
    [remoteIds, machines],
  );
  const defaultId = useDefaultMachineId(machineOptions) ?? LOCAL_MACHINE_ID;
  const [selectedId, setSelectedId] = useState<string>();
  const machineId =
    selectedId && machineOptions.some((machine) => machine.id === selectedId)
      ? selectedId
      : defaultId;
  const isRemote = machineId !== LOCAL_MACHINE_ID;
  const hasMachineSelector = machineOptions.length > 1;

  const remoteQuery = useSettingsQuery({ machineId, enabled: isRemote });
  const remoteLoad = listLoadState([remoteQuery]);
  const queryClient = useQueryClient();
  const remoteMutation = useUpdateSettingsMutation({
    scope: { id: 'machine-general-settings' },
    onError: (_error, variables) =>
      queryClient.invalidateQueries({ queryKey: queryKeys.machine.settings(variables.machineId) }),
  });

  const persistRemote = (update: UserSettingsUpdate) => {
    queryClient.setQueryData<UserSettings>(
      queryKeys.machine.settings(machineId),
      (current) => current && { ...current, ...update },
    );
    remoteMutation.mutateAsync({ machineId, update: () => update }).then(
      () => toast.success('Saved', { id: 'settings-saved' }),
      () => toast.error('Failed to update settings'),
    );
  };

  const remoteHandlers: MachineSettingsHandlers = {
    onPersistSecret: (field, value) => persistRemote({ [field]: value || null }),
    onAutoSteerQueuedMessagesChange: (enabled) =>
      persistRemote({ auto_steer_queued_messages: enabled }),
    onTitleModelChange: (modelId) => persistRemote({ title_model_id: modelId }),
    onAutoArchiveIdleDaysChange: (days) => persistRemote({ auto_archive_idle_days: days }),
  };

  return (
    <div className={styles.general}>
      <h2 className={styles['page-title']}>General</h2>

      {hasMachineSelector && (
        <div>
          <Label className={styles.label}>Machine</Label>
          <Select
            value={machineId}
            onChange={(e) => setSelectedId(e.target.value)}
            className={styles['machine-select']}
            aria-label="Machine"
          >
            {machineOptions.map((machine) => (
              <option key={machine.id} value={machine.id}>
                {machine.name}
              </option>
            ))}
          </Select>
        </div>
      )}

      {!isRemote ? (
        <MachineSettingsCards
          machineId={machineId}
          fields={fields}
          settings={settings}
          {...localHandlers}
        />
      ) : remoteQuery.data ? (
        <MachineSettingsCards
          machineId={machineId}
          fields={fields}
          settings={remoteQuery.data}
          {...remoteHandlers}
        />
      ) : remoteLoad.loadFailed ? (
        <LoadErrorState variant="inline" message="Couldn't load settings" load={remoteLoad} />
      ) : (
        <div className={styles.loading}>
          <Spinner size="md" />
        </div>
      )}

      <SectionCard title="Data Management">
        <SettingRow
          title="Delete All Chats"
          desc={
            hasMachineSelector
              ? 'Permanently delete all chat history on every connected machine. This action cannot be undone.'
              : 'Permanently delete all chat history. This action cannot be undone.'
          }
        >
          <Button type="button" onClick={onDeleteAllChats} variant="outline" size="sm">
            Delete All
          </Button>
        </SettingRow>
      </SectionCard>
    </div>
  );
}
