import {
  MachineSelect,
  RemoteSettingsPending,
} from '@/components/settings/MachineSettings/MachineSettings';
import { SectionCard, SettingRow } from '@/components/settings/SettingsCard/SettingsCard';
import { Switch } from '@/components/ui/primitives/Switch/Switch';
import { useMachineSettings } from '@/hooks/useMachineSettings';
import { LOCAL_MACHINE_NAME } from '@/store/machineStore';
import type { NotifySetting, UserSettings } from '@/types/user.types';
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

interface NotificationsSettingsTabProps {
  settings: UserSettings;
  onNotificationsEnabledChange: (enabled: boolean) => void;
  onNotifySettingChange: (setting: NotifySetting, enabled: boolean) => void;
}

function NotificationCards({
  settings,
  onNotificationsEnabledChange,
  onNotifySettingChange,
}: NotificationsSettingsTabProps) {
  return (
    <>
      <SectionCard title="Alerts">
        <SettingRow title="Notifications" desc="Notify when an agent needs you or finishes.">
          <Switch
            checked={settings.notifications_enabled}
            onCheckedChange={onNotificationsEnabledChange}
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
                onCheckedChange={(enabled) => onNotifySettingChange(key, enabled)}
                aria-label={`Notify for ${title.toLowerCase()}`}
              />
            </SettingRow>
          ))}
        </SectionCard>
      )}
    </>
  );
}

export function NotificationsSettingsTab(props: NotificationsSettingsTabProps) {
  const {
    machineOptions,
    machine,
    selectMachine,
    isRemote,
    remoteSettings,
    remoteLoad,
    persistRemote,
  } = useMachineSettings();

  return (
    <div className={styles.notifications}>
      <h2 className={styles['page-title']}>Notifications</h2>

      {machineOptions.length > 1 && (
        <div>
          <MachineSelect options={machineOptions} value={machine.id} onChange={selectMachine} />
          {isRemote && (
            <p className={styles.description}>
              These settings apply to devices signed in to {machine.name} directly. Notifications in
              this app follow {LOCAL_MACHINE_NAME}.
            </p>
          )}
        </div>
      )}

      {!isRemote ? (
        <NotificationCards {...props} />
      ) : remoteSettings ? (
        <NotificationCards
          settings={remoteSettings}
          onNotificationsEnabledChange={(enabled) =>
            persistRemote({ notifications_enabled: enabled })
          }
          onNotifySettingChange={(setting, enabled) => persistRemote({ [setting]: enabled })}
        />
      ) : (
        <RemoteSettingsPending load={remoteLoad} />
      )}
    </div>
  );
}
