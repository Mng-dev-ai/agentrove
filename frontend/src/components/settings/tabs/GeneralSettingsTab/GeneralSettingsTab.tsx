import { useState } from 'react';
import { useDraftField } from '@/hooks/useDraftField';
import { useMachineSettings } from '@/hooks/useMachineSettings';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Select } from '@/components/ui/primitives/Select/Select';
import { Switch } from '@/components/ui/primitives/Switch/Switch';
import {
  MachineSelect,
  RemoteSettingsPending,
} from '@/components/settings/MachineSettings/MachineSettings';
import { SectionCard, SettingRow } from '@/components/settings/SettingsCard/SettingsCard';
import type { ApiFieldKey, GeneralSecretFieldConfig } from '@/types/settings.types';
import type { UserSettings } from '@/types/user.types';
import { SecretInput } from '@/components/settings/inputs/SecretInput/SecretInput';
import { ModelSelector } from '@/components/chat/model-selector/ModelSelector';
import { useMachineCapability } from '@/hooks/queries/useMachineQueries';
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
  const {
    machineOptions,
    machine,
    selectMachine,
    isRemote,
    remoteSettings,
    remoteLoad,
    persistRemote,
  } = useMachineSettings();
  const hasMachineSelector = machineOptions.length > 1;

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
        <MachineSelect options={machineOptions} value={machine.id} onChange={selectMachine} />
      )}

      {!isRemote ? (
        <MachineSettingsCards
          machineId={machine.id}
          fields={fields}
          settings={settings}
          {...localHandlers}
        />
      ) : remoteSettings ? (
        <MachineSettingsCards
          machineId={machine.id}
          fields={fields}
          settings={remoteSettings}
          {...remoteHandlers}
        />
      ) : (
        <RemoteSettingsPending load={remoteLoad} />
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
