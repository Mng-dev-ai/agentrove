import { useCallback } from 'react';
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseQueryResult,
} from '@tanstack/react-query';
import { useOnlineRemoteMachineIds } from '@/store/machineStore';
import { automationService } from '@/services/automationService';
import { chatService } from '@/services/chatService';
import { channelService } from '@/services/channelService';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { createMutation } from '@/hooks/queries/createMutation';
import { listLoadState, retryTransientOnce, type ListLoadState } from '@/hooks/queries/listLoad';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import type {
  Automation,
  AutomationCreateRequest,
  AutomationRunResponse,
  AutomationUpdateRequest,
} from '@/types/automation.types';

const TARGET_CHATS_PER_PAGE = 50;

function invalidateAutomations(queryClient: QueryClient, machineId: string) {
  void queryClient.invalidateQueries({ queryKey: queryKeys.machine.automations(machineId) });
}

export interface MachineAutomation {
  automation: Automation;
  machineId: string;
}

export const useAutomationsAcrossMachines = (
  filterMachineId: string | null,
): {
  items: MachineAutomation[] | null;
  load: ListLoadState;
} => {
  const remoteIds = useOnlineRemoteMachineIds();
  const combine = useCallback(
    (results: UseQueryResult<Automation[]>[]) => {
      const shown = [LOCAL_MACHINE_ID, ...remoteIds]
        .map((machineId, index) => ({ machineId, result: results[index] }))
        .filter(({ machineId }) => !filterMachineId || machineId === filterMachineId);
      const load = listLoadState(shown.map(({ result }) => result));
      if (shown.some(({ result }) => result.isLoading)) return { items: null, load };
      return {
        items: shown.flatMap(({ machineId, result }) =>
          (result.data ?? []).map((automation) => ({ automation, machineId })),
        ),
        load,
      };
    },
    [remoteIds, filterMachineId],
  );
  return useQueries({
    queries: [LOCAL_MACHINE_ID, ...remoteIds].map((machineId) => ({
      queryKey: queryKeys.machine.automations(machineId),
      queryFn: () => automationService.listAutomations(machineId),
      staleTime: 30_000,
      retry: retryTransientOnce,
    })),
    combine,
  });
};

export const useCreateAutomationMutation = createMutation<
  Automation,
  Error,
  { data: AutomationCreateRequest; machineId: string }
>(
  ({ data, machineId }) => automationService.createAutomation(data, machineId),
  (queryClient, _data, variables) => invalidateAutomations(queryClient, variables.machineId),
);

export const useUpdateAutomationMutation = createMutation<
  Automation,
  Error,
  { automationId: string; data: AutomationUpdateRequest; machineId: string }
>(
  ({ automationId, data, machineId }) =>
    automationService.updateAutomation(automationId, data, machineId),
  (queryClient, _data, variables) => invalidateAutomations(queryClient, variables.machineId),
);

export const useDeleteAutomationMutation = createMutation<
  void,
  Error,
  { automationId: string; machineId: string }
>(
  ({ automationId, machineId }) => automationService.deleteAutomation(automationId, machineId),
  (queryClient, _data, variables) => invalidateAutomations(queryClient, variables.machineId),
);

// A failed one-time run leaves its row disabled ("Didn't start"), so refetch either way.
export const useRunAutomationMutation = () => {
  const queryClient = useQueryClient();
  return useMutation<AutomationRunResponse, Error, { automationId: string; machineId: string }>({
    mutationFn: ({ automationId, machineId }) =>
      automationService.runAutomation(automationId, machineId),
    onSuccess: (data, variables) => {
      void queryClient.invalidateQueries({
        queryKey: data.channel_id
          ? queryKeys.channels(variables.machineId)
          : queryKeys.machine.chats(variables.machineId),
      });
    },
    onSettled: (_data, _error, variables) =>
      invalidateAutomations(queryClient, variables.machineId),
  });
};

// Chats an automation can deliver into, sub-threads included.
export const useTargetChatsQuery = (machineId: string, workspaceId: string, enabled: boolean) =>
  useInfiniteQuery({
    queryKey: queryKeys.machine.chatsInWorkspace(machineId, workspaceId),
    queryFn: ({ pageParam }) =>
      chatService.listChats(machineId, {
        workspace_id: workspaceId,
        include_sub_threads: true,
        page: pageParam,
        per_page: TARGET_CHATS_PER_PAGE,
      }),
    getNextPageParam: (lastPage) =>
      lastPage.page < lastPage.pages ? lastPage.page + 1 : undefined,
    initialPageParam: 1,
    enabled,
    retry: retryTransientOnce,
  });

export const useTargetChannelsQuery = (machineId: string, workspaceId: string, enabled: boolean) =>
  useQuery({
    queryKey: queryKeys.channels(machineId),
    queryFn: () => channelService.listChannels(machineId),
    select: (channels) => channels.filter((channel) => channel.workspace_id === workspaceId),
    enabled,
    staleTime: 30_000,
    retry: retryTransientOnce,
  });
