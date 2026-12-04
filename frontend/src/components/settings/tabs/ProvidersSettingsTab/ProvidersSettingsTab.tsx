import { useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ChevronRight } from 'lucide-react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';
import { SectionCard, SettingRow } from '@/components/settings/SettingsCard/SettingsCard';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Switch } from '@/components/ui/primitives/Switch/Switch';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useMachineCapability } from '@/hooks/queries/useMachineQueries';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { useSettingsQuery, useUpdateSettingsMutation } from '@/hooks/queries/useSettingsQueries';
import type { AgentKind } from '@/types/chat.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import styles from './ProvidersSettingsTab.module.scss';

const AGENTS: Record<AgentKind, { label: string; signIn: ReactNode }> = {
  claude: {
    label: 'Claude',
    signIn: (
      <>
        Sign in with <code>claude auth login</code>
      </>
    ),
  },
  codex: {
    label: 'Codex',
    signIn: (
      <>
        Sign in with <code>codex login</code>
      </>
    ),
  },
  copilot: {
    label: 'GitHub Copilot',
    signIn: (
      <>
        Sign in with <code>copilot login</code>
      </>
    ),
  },
  grok: {
    label: 'Grok',
    signIn: (
      <>
        Sign in with <code>grok login</code>
      </>
    ),
  },
  opencode: {
    label: 'OpenCode',
    signIn: (
      <>
        Sign in with <code>opencode auth login</code>
      </>
    ),
  },
  antigravity: { label: 'Antigravity', signIn: 'Sign in with Google in a terminal' },
};

const pluralModels = (count: number) => (count === 1 ? '1 model' : `${count} models`);

function RowTitle({ label, count }: { label: string; count: string }) {
  return (
    <>
      {label} <span className={styles.count}>{count}</span>
    </>
  );
}

export function ProvidersSettingsTab() {
  const queryClient = useQueryClient();
  const { data: models = [] } = useModelsQuery();
  const { data: settings } = useSettingsQuery();
  const canToggle = useMachineCapability(LOCAL_MACHINE_ID, 'provider_toggles') === true;
  const mutation = useUpdateSettingsMutation({ scope: { id: 'provider-toggles' } });
  const [expanded, setExpanded] = useState(false);
  // Each write's response replaces the settings cache, so a switch shows its own
  // value until its latest write settles instead of a queued write's stale one.
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const latestWrite = useRef<Record<string, number>>({});

  const isOn = (key: string) => !(pending[key] ?? settings?.disabled_providers?.includes(key));

  const setProvider = (key: string, on: boolean) => {
    const write = (latestWrite.current[key] ?? 0) + 1;
    latestWrite.current[key] = write;
    setPending((prev) => ({ ...prev, [key]: !on }));
    mutation
      .mutateAsync({
        machineId: LOCAL_MACHINE_ID,
        update: (current) => {
          const others = (current.disabled_providers ?? []).filter((k) => k !== key);
          return { disabled_providers: on ? others : [...others, key] };
        },
      })
      .then(
        () =>
          queryClient.invalidateQueries({ queryKey: queryKeys.machine.models(LOCAL_MACHINE_ID) }),
        () => {
          toast.error("Couldn't save providers");
          return queryClient.invalidateQueries({
            queryKey: queryKeys.machine.settings(LOCAL_MACHINE_ID),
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
  const agentKinds = [...new Set(models.map((m) => m.agent_kind))];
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
  const switchesDisabled = !canToggle || !settings;

  const renderSwitch = (key: string, label: string, disabled = switchesDisabled) => (
    <Switch
      checked={isOn(key)}
      onCheckedChange={(on) => setProvider(key, on)}
      disabled={disabled}
      aria-label={label}
    />
  );

  return (
    <div className={styles.providers}>
      <div className={styles.header}>
        <h2 className={styles['page-title']}>Providers</h2>
        <p className={styles.description}>
          Turn off the agents you don&apos;t use. Their models disappear from every model picker.
          Applies to this machine.
        </p>
        {!canToggle && (
          <p className={styles.description}>Update this machine to choose its providers.</p>
        )}
      </div>

      <SectionCard title="Agents">
        {agentKinds.map((kind) => {
          const { label, signIn } = AGENTS[kind];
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
                      {renderSwitch(
                        provider,
                        `${providerLabel} (OpenCode)`,
                        switchesDisabled || !parentOn,
                      )}
                    </SettingRow>
                  ))}
                </div>
              )}
            </div>
          );
        })}
      </SectionCard>

      <p className={styles.note}>
        Chats, automations and channels already using a model from a provider you turn off keep
        working.
      </p>
    </div>
  );
}
