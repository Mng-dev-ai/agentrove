import { useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { useQueryClient } from '@tanstack/react-query';
import { useDefaultMachineId } from '@/hooks/useMachineFilter';
import { listLoadState } from '@/hooks/queries/listLoad';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { useSettingsQuery, useUpdateSettingsMutation } from '@/hooks/queries/useSettingsQueries';
import {
  LOCAL_MACHINE_NAME,
  useMachineStore,
  useOnlineRemoteMachineIds,
} from '@/store/machineStore';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type { UserSettings, UserSettingsUpdate } from '@/types/user.types';

export function useMachineSettings() {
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
  const defaultId = useDefaultMachineId(machineOptions);
  const [selectedId, setSelectedId] = useState<string>();
  const machine =
    machineOptions.find((option) => option.id === selectedId) ??
    machineOptions.find((option) => option.id === defaultId) ??
    machineOptions[0];
  const query = useSettingsQuery({ machineId: machine.id });
  const queryClient = useQueryClient();
  const mutation = useUpdateSettingsMutation({ scope: { id: 'machine-settings' } });

  const persist = (update: UserSettingsUpdate) => {
    const queryKey = queryKeys.machine.settings(machine.id);
    const previous = queryClient.getQueryData<UserSettings>(queryKey);
    queryClient.setQueryData<UserSettings>(
      queryKey,
      (current) => current && { ...current, ...update },
    );
    mutation.mutateAsync({ machineId: machine.id, update: () => update }).then(
      () => toast.success('Saved', { id: 'settings-saved' }),
      () => {
        const fields = Object.keys(update) as (keyof UserSettingsUpdate & keyof UserSettings)[];
        // Only keys still holding this write's value: a newer write to the same key keeps its own.
        queryClient.setQueryData<UserSettings>(
          queryKey,
          (current) =>
            current &&
            previous && {
              ...current,
              ...Object.fromEntries(
                fields
                  .filter((field) => current[field] === update[field])
                  .map((field) => [field, previous[field]]),
              ),
            },
        );
        void queryClient.invalidateQueries({ queryKey });
        toast.error('Failed to update settings');
      },
    );
  };

  return {
    machineOptions,
    machine,
    selectMachine: setSelectedId,
    settings: query.data,
    load: listLoadState([query]),
    persist,
  };
}
