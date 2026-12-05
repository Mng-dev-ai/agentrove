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
  const isRemote = machine.id !== LOCAL_MACHINE_ID;

  const remoteQuery = useSettingsQuery({ machineId: machine.id, enabled: isRemote });
  const queryClient = useQueryClient();
  const remoteMutation = useUpdateSettingsMutation({
    scope: { id: 'machine-settings' },
    onError: (_error, variables) =>
      queryClient.invalidateQueries({ queryKey: queryKeys.machine.settings(variables.machineId) }),
  });

  const persistRemote = (update: UserSettingsUpdate) => {
    queryClient.setQueryData<UserSettings>(
      queryKeys.machine.settings(machine.id),
      (current) => current && { ...current, ...update },
    );
    remoteMutation.mutateAsync({ machineId: machine.id, update: () => update }).then(
      () => toast.success('Saved', { id: 'settings-saved' }),
      () => toast.error('Failed to update settings'),
    );
  };

  return {
    machineOptions,
    machine,
    selectMachine: setSelectedId,
    isRemote,
    remoteSettings: remoteQuery.data,
    remoteLoad: listLoadState([remoteQuery]),
    persistRemote,
  };
}
