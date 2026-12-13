import { useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';
import {
  MachineSelect,
  RemoteSettingsPending,
} from '@/components/settings/MachineSettings/MachineSettings';
import { SectionCard, SettingRow } from '@/components/settings/SettingsCard/SettingsCard';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Switch } from '@/components/ui/primitives/Switch/Switch';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useMachineCapabilityQuery } from '@/hooks/queries/useMachineQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useUpdateSettingsMutation } from '@/hooks/queries/useSettingsQueries';
import { useMachineSettings } from '@/hooks/useMachineSettings';
import { AGENT_LABELS, isAgentKind, type AgentKind } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { UserSettings } from '@/types/user.types';
import styles from './ProvidersSettingsTab.module.scss';

const SIGN_IN: Record<AgentKind, ReactNode> = {
  claude: (
    <>
      Sign in with <code>claude auth login</code>
    </>
  ),
  codex: (
    <>
      Sign in with <code>codex login</code>
    </>
  ),
  copilot: (
    <>
      Sign in with <code>copilot login</code>
    </>
  ),
  grok: (
    <>
      Sign in with <code>grok login</code>
    </>
  ),
  opencode: (
    <>
      Sign in with <code>opencode auth login</code>
    </>
  ),
  antigravity: (
    <>
      Sign in with <code>antigravity login</code>
    </>
  ),
};

const pluralModels = (count: number) => (count === 1 ? '1 model' : `${count} models`);

function RowTitle({ label, count }: { label: string; count: string }) {
  return (
    <>
      {label} <span className={styles.count}>{count}</span>
    </>
  );
}

interface ProviderCardsProps {
  machineId: string;
  settings: UserSettings;
  canToggle: boolean;
}

function ProviderCards({ machineId, settings, canToggle }: ProviderCardsProps) {
  const queryClient = useQueryClient();
  const { data: models = [] } = useModelsQuery({ machineId });
  const mutation = useUpdateSettingsMutation({ scope: { id: 'provider-toggles' } });
  const [expanded, setExpanded] = useState(false);
  // Each write's response replaces the settings cache, so a switch shows its own
  // value until its latest write settles instead of a queued write's stale one.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const latestWrite = useRef<Record<string, number>>({});

  const isOn = (key: string) => !(pending[key] ?? settings.disabled_providers?.includes(key));

  const setProvider = (key: string, on: boolean) => {
    const write = (latestWrite.current[key] ?? 0) + 1;
    latestWrite.current[key] = write;
    setPending((prev) => ({ ...prev, [key]: !on }));
    mutation
      .mutateAsync({
        machineId,
        update: (current) => {
          const others = (current.disabled_providers ?? []).filter((k) => k !== key);
          return { disabled_providers: on ? others : [...others, key] };
        },
      })
      .then(
        () => queryClient.invalidateQueries({ queryKey: queryKeys.machine.models(machineId) }),
        () => {
          toast.error("Couldn't save providers");
          return queryClient.invalidateQueries({
            queryKey: queryKeys.machine.settings(machineId),
          });
        },
      )
      .finally(() => {
        if (latestWrite.current[key] !== write) return;
        setPending((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      });
  };

  const current = models.filter((m) => !m.legacy);
  const agentKinds = [...new Set(models.map((m) => m.agent_kind))].filter(isAgentKind);
  const openCodeProviders = new Map<string, { label: string; count: number }>();
  for (const model of models) {
    if (model.agent_kind !== 'opencode' || !model.provider) continue;
    const entry = openCodeProviders.get(model.provider) ?? {
      label: model.provider_label ?? model.provider,
      count: 0,
    };
    if (!model.legacy) entry.count += 1;
    openCodeProviders.set(model.provider, entry);
  }
  const renderSwitch = (key: string, label: string, disabled = !canToggle) => (
    <Switch
      checked={isOn(key)}
      onCheckedChange={(on) => setProvider(key, on)}
      disabled={disabled}
      aria-label={label}
    />
  );

  return (
    <SectionCard title="Agents">
      {agentKinds.map((kind) => {
        const label = AGENT_LABELS[kind];
        const signIn = SIGN_IN[kind];
        const kindModels = current.filter((m) => m.agent_kind === kind);
        if (kind !== 'opencode') {
          return (
            <SettingRow
              key={kind}
              title={<RowTitle label={label} count={pluralModels(kindModels.length)} />}
              desc={signIn}
            >
              {renderSwitch(kind, label)}
            </SettingRow>
          );
        }
        const parentOn = isOn(kind);
        const enabledCount = parentOn
          ? kindModels.filter((m) => !m.provider || isOn(m.provider)).length
          : 0;
        return (
          <div key={kind}>
            <SettingRow
              title={
                <Button
                  type="button"
                  variant="unstyled"
                  className={styles.expand}
                  aria-expanded={expanded}
                  onClick={() => setExpanded((open) => !open)}
                >
                  <RowTitle
                    label={label}
                    count={`${enabledCount} of ${pluralModels(kindModels.length)}`}
                  />
                  <ChevronRight
                    className={clsx(styles.chevron, expanded && styles['chevron--open'])}
                  />
                </Button>
              }
              desc={signIn}
            >
              {renderSwitch(kind, label)}
            </SettingRow>
            {expanded && (
              <div className={styles.subrows}>
                {[...openCodeProviders].map(([provider, { label: providerLabel, count }]) => (
                  <SettingRow
                    key={provider}
                    title={<RowTitle label={providerLabel} count={pluralModels(count)} />}
                  >
                    {renderSwitch(provider, `${providerLabel} (OpenCode)`, !canToggle || !parentOn)}
                  </SettingRow>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </SectionCard>
  );
}

export function ProvidersSettingsTab() {
  const { machineOptions, machine, selectMachine, settings, load } = useMachineSettings();
  const capability = useMachineCapabilityQuery(machine.id, 'provider_toggles');
  const canToggle = capability.data === true;
  const showSelect = machineOptions.length > 1;

  return (
    <div className={styles.providers}>
      <div className={styles.header}>
        <h2 className={styles['page-title']}>Providers</h2>
        <p className={styles.description}>
          Turn off the agents you don&apos;t use. Their models disappear from every model picker.
          {!showSelect && ' Applies to this machine.'}
        </p>
        {capability.isSuccess && !canToggle && (
          <p className={styles.description}>
            Update {machine.id === LOCAL_MACHINE_ID ? 'this machine' : machine.name} to choose its
            providers.
          </p>
        )}
      </div>

      {showSelect && (
        <MachineSelect options={machineOptions} value={machine.id} onChange={selectMachine} />
      )}

      {settings ? (
        <ProviderCards
          key={machine.id}
          machineId={machine.id}
          settings={settings}
          canToggle={canToggle}
        />
      ) : (
        <RemoteSettingsPending load={load} />
      )}

      <p className={styles.note}>
        Chats, automations and channels already using a model from a provider you turn off keep
        working.
      </p>
    </div>
  );
}
