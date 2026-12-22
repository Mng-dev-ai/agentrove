import { memo, useCallback, useMemo, useState } from 'react';
import clsx from 'clsx';
import { Plus, Star } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import { Dropdown, type DropdownPosition } from '@/components/ui/primitives/Dropdown/Dropdown';
import type { DropdownItemType } from '@/components/ui/primitives/Dropdown/Dropdown';
import { useAuthStore } from '@/store/authStore';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useModelStore } from '@/store/modelStore';
import { useModelsQuery } from '@/hooks/queries/useModelQueries';
import { ProviderIcon } from '@/components/ui/icons/ProviderIcon';
import { ProviderIconStack } from '@/components/ui/icons/ProviderIconStack';
import { AGENT_ICONS } from '@/components/ui/icons/providerIcons';
import { AgentFilterChips } from '@/components/chat/model-selector/AgentFilterChips';
import { formatNumberCompact } from '@/utils/format';
import type { AgentKind, Model } from '@/types/chat.types';
import styles from './ModelSelector.module.scss';

export interface ModelSelectorProps {
  selectedModelId: string;
  onModelChange: (modelId: string) => void;
  dropdownPosition?: DropdownPosition;
  dropdownMaxHeight?: string;
  disabled?: boolean;
  compact?: boolean;
  variant?: 'default' | 'text' | 'field' | 'pill';
  dropdownAlign?: 'left' | 'right';
  machineId?: string;
  onInlineSelect?: () => void;
  // The New thread modal's agents, one model each (a model can repeat). A row's plus adds
  // another agent; with several, a click adds or removes one and the panel stays open.
  agents?: {
    modelIds: readonly string[];
    onAdd: (modelId: string) => void;
    onRemove: (modelId: string) => void;
  };
}

export const ModelSelector = memo(function ModelSelector({
  selectedModelId,
  onModelChange,
  dropdownPosition = 'bottom',
  dropdownMaxHeight,
  dropdownAlign,
  disabled = false,
  compact = true,
  variant = 'default',
  machineId,
  onInlineSelect,
  agents,
}: ModelSelectorProps) {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const launchSettled = useLaunchSettled();
  const {
    data: models = [],
    isLoading,
    isPending,
  } = useModelsQuery({
    enabled: isAuthenticated,
    machineId,
  });
  const favoriteModelIds = useModelStore((state) => state.favoriteModelIds);

  const [agentFilter, setAgentFilter] = useState<AgentKind | null>(null);

  const agentModelIds = agents?.modelIds;
  const filteredModels = useMemo(() => {
    const inUseIds = agentModelIds ?? [selectedModelId];
    return models.filter(
      (m) =>
        inUseIds.includes(m.model_id) ||
        (m.enabled !== false && (!m.legacy || favoriteModelIds.includes(m.model_id))),
    );
  }, [models, agentModelIds, selectedModelId, favoriteModelIds]);

  const favoriteIdSet = useMemo(() => new Set(favoriteModelIds), [favoriteModelIds]);

  const agentKinds = useMemo(() => {
    const kinds: AgentKind[] = [];
    filteredModels.forEach((m) => {
      if (!kinds.includes(m.agent_kind)) kinds.push(m.agent_kind);
    });
    return kinds;
  }, [filteredModels]);

  const groupedItems = useMemo(() => {
    const visibleModels = agentFilter
      ? filteredModels.filter((m) => m.agent_kind === agentFilter)
      : filteredModels;
    // Favorites ordered by when each model was starred, not alphabetically.
    const modelById = new Map(visibleModels.map((m) => [m.model_id, m]));
    const favoriteModels = favoriteModelIds
      .map((id) => modelById.get(id))
      .filter((m): m is Model => m !== undefined);
    const restModels = visibleModels.filter((m) => !favoriteIdSet.has(m.model_id));

    const items: DropdownItemType<Model>[] = favoriteModels.map((model) => ({
      type: 'item',
      data: model,
    }));
    if (favoriteModels.length > 0 && restModels.length > 0) items.push({ type: 'divider' });
    restModels.forEach((model) => items.push({ type: 'item', data: model }));
    return items;
  }, [filteredModels, agentFilter, favoriteModelIds, favoriteIdSet]);

  // Reopen with the full list — a lingering agent filter would hide the selected model's row.
  const handleOpenChange = useCallback((isOpen: boolean) => {
    if (!isOpen) setAgentFilter(null);
  }, []);

  const selectedModel = filteredModels.find((m) => m.model_id === selectedModelId);

  if (isLoading || (isPending && !launchSettled)) {
    return (
      <div className={styles.status}>
        <div className={styles['status-pill']} />
      </div>
    );
  }

  if (filteredModels.length === 0) {
    return (
      <div className={styles.status}>
        <span className={styles['status-text']}>No models</span>
      </div>
    );
  }

  const activeModel = selectedModel || filteredModels[0];
  const activeIcon = AGENT_ICONS[activeModel.agent_kind];
  const agentCount = (modelId: string) =>
    agents ? agents.modelIds.filter((id) => id === modelId).length : 0;
  const isGroup = !!agents && agents.modelIds.length > 1;
  const groupKinds = agents?.modelIds.flatMap((id) => {
    const model = filteredModels.find((m) => m.model_id === id);
    return model ? [model.agent_kind] : [];
  });
  return (
    <Dropdown
      value={activeModel}
      items={groupedItems}
      getItemKey={(model) => model.model_id}
      getItemLabel={(model) => model.name}
      getItemShortLabel={isGroup ? () => `${agents.modelIds.length} agents` : undefined}
      isItemSelected={agents && ((model) => agents.modelIds.includes(model.model_id))}
      keepOpenOnSelect={isGroup}
      onSelect={(model) => {
        if (!isGroup) onModelChange(model.model_id);
        else if (agents.modelIds.includes(model.model_id)) agents.onRemove(model.model_id);
        else agents.onAdd(model.model_id);
      }}
      leftIcon={activeIcon}
      triggerIcon={
        isGroup && groupKinds ? <ProviderIconStack agentKinds={groupKinds} /> : undefined
      }
      ariaLabel="Model"
      // Wide enough for the agents hint on one line
      width={agents ? '18rem' : '16rem'}
      dropdownPosition={dropdownPosition}
      maxHeight={dropdownMaxHeight}
      disabled={disabled}
      compact={compact}
      searchable
      searchPlaceholder="Filter..."
      selectionStyle={agents ? 'background' : 'accent'}
      triggerVariant={variant}
      dropdownAlign={dropdownAlign}
      onOpenChange={handleOpenChange}
      onInlineSelect={onInlineSelect}
      renderHeader={
        agentKinds.length > 1
          ? () => (
              <AgentFilterChips
                agentKinds={agentKinds}
                value={agentFilter}
                onChange={setAgentFilter}
              />
            )
          : undefined
      }
      renderFooter={
        agents
          ? () => (
              <p className={styles.hint}>
                {isGroup
                  ? `${agents.modelIds.length} agents · click a highlighted model to remove it`
                  : 'Click to switch model · + adds it as another agent'}
              </p>
            )
          : undefined
      }
      renderItem={(model, isSelected) => {
        const isFavorite = favoriteIdSet.has(model.model_id);
        const count = agentCount(model.model_id);
        return (
          <div className={styles.item}>
            <ProviderIcon agentKind={model.agent_kind} className={styles['item-icon']} />
            <FloatingTooltip content={model.name} className={styles['item-tooltip']}>
              <span
                className={clsx(
                  styles['item-label'],
                  isSelected && styles['item-label--selected'],
                  agents && isSelected && styles['item-label--agent'],
                )}
              >
                {model.name}
                {count > 1 && <span className={styles['item-count']}> ×{count}</span>}
              </span>
            </FloatingTooltip>
            {model.context_window != null && model.context_window > 0 && (
              <span className={styles['item-context']}>
                {formatNumberCompact(model.context_window)}
              </span>
            )}
            {agents && model.enabled !== false && (
              <Button
                type="button"
                variant="unstyled"
                aria-label={`Add ${model.name} as another agent`}
                onClick={(event) => {
                  event.stopPropagation();
                  agents.onAdd(model.model_id);
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.stopPropagation();
                  }
                }}
                className={clsx(styles['favorite-button'], styles['add-button'])}
              >
                <Plus className={styles['favorite-icon']} />
              </Button>
            )}
            <Button
              type="button"
              variant="unstyled"
              aria-label={isFavorite ? 'Remove from favorites' : 'Add to favorites'}
              aria-pressed={isFavorite}
              onClick={(event) => {
                event.stopPropagation();
                useModelStore.getState().toggleFavoriteModel(model.model_id);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.stopPropagation();
                }
              }}
              className={clsx(
                styles['favorite-button'],
                isFavorite && styles['favorite-button--active'],
              )}
            >
              <Star
                className={clsx(
                  styles['favorite-icon'],
                  isFavorite && styles['favorite-icon--active'],
                )}
              />
            </Button>
          </div>
        );
      }}
    />
  );
});
