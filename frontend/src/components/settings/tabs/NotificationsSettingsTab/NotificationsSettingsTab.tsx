import {
  MachineSelect,
  RemoteSettingsPending,
} from '@/components/settings/MachineSettings/MachineSettings';
import { SectionCard, SettingRow } from '@/components/settings/SettingsCard/SettingsCard';
import { Switch } from '@/components/ui/primitives/Switch/Switch';
import { useMachineSettings } from '@/hooks/useMachineSettings';
import { LOCAL_MACHINE_NAME } from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { NotifySetting, UserSettings, UserSettingsUpdate } from '@/types/user.types';
import styles from './NotificationsSettingsTab.module.scss';

const NOTIFY_SETTINGS: { key: NotifySetting; title: string; desc: string }[] = [
  {
    key: 'notify_permission_requests',
    title: 'Permission requests',
    desc: 'Tool approvals and plans waiting for your review.',
  },
  { key: 'notify_questions', title: 'Questions', desc: 'Agents asking you to choose an answer.' },
  { key: 'notify_completions', title: 'Chat finished', desc: 'A chat completes or fails.' },
  {
    key: 'notify_inbox_messages',
    title: 'Inbox messages',
    desc: 'Messages an agent sends to your inbox.',
  },
  {
    key: 'notify_sub_threads',
    title: 'Sub-threads',
    desc: 'Include sub-thread chats. When off, only parent chats notify; inbox messages always do.',
  },
];

interface NotificationCardsProps {
  settings: UserSettings;
  persist: (update: UserSettingsUpdate) => void;
}

function NotificationCards({ settings, persist }: NotificationCardsProps) {
  return (
    <>
      <SectionCard title="Alerts">
        <SettingRow title="Notifications" desc="Notify when an agent needs you or finishes.">
          <Switch
            checked={settings.notifications_enabled}
            onCheckedChange={(enabled) => persist({ notifications_enabled: enabled })}
            aria-label="Notifications"
          />
        </SettingRow>
      </SectionCard>

      {settings.notifications_enabled && (
        <SectionCard title="Notify me about">
          {NOTIFY_SETTINGS.map(({ key, title, desc }) => (
            <SettingRow key={key} title={title} desc={desc}>
              <Switch
                checked={settings[key]}
                onCheckedChange={(enabled) => persist({ [key]: enabled })}
                aria-label={`Notify for ${title.toLowerCase()}`}
              />
            </SettingRow>
          ))}
        </SectionCard>
      )}
    </>
  );
}

export function NotificationsSettingsTab() {
  const { machineOptions, machine, selectMachine, settings, load, persist } = useMachineSettings();

  return (
    <div className={styles.notifications}>
      <h2 className={styles['page-title']}>Notifications</h2>

      {machineOptions.length > 1 && (
        <div>
          <MachineSelect options={machineOptions} value={machine.id} onChange={selectMachine} />
          {machine.id !== LOCAL_MACHINE_ID && (
            <p className={styles.description}>
              These settings apply to devices signed in to {machine.name} directly. Notifications in
              this app follow {LOCAL_MACHINE_NAME}.
            </p>
          )}
        </div>
      )}

      {settings ? (
        <NotificationCards settings={settings} persist={persist} />
      ) : (
        <RemoteSettingsPending load={load} />
      )}
    </div>
  );
}
