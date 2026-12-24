import { useQuery, type InfiniteData } from '@tanstack/react-query';
import { workspaceService } from '@/services/workspaceService';
import type {
  Workspace,
  CreateWorkspaceRequest,
  UpdateWorkspaceRequest,
} from '@/types/workspace.types';
import type { PaginatedChats, PaginatedResponse } from '@/types/api.types';
import type { Chat, ChatSearchResponse } from '@/types/chat.types';
import type { Channel } from '@/types/channel.types';
import { useChannelStore } from '@/store/channelStore';
import { forgetWorkspace } from '@/store/forgetChat';
import { useMachineOnline } from '@/store/machineStore';
import { LOCAL_MACHINE_ID, type MachineQueryOptions } from '@/types/machine.types';
import { savedChatsStorage } from '@/utils/storage';
import { createMutation } from './createMutation';
import { queryKeys } from './queryKeys';

const EMPTY_WORKSPACES: Workspace[] = [];

const selectWorkspaces = (data: PaginatedResponse<Workspace>) => data.items;

// Search results carry no Chat records; every other machine chat cache is a page or pages.
function listedChats(
  data: InfiniteData<PaginatedChats> | PaginatedChats | ChatSearchResponse | undefined,
): Chat[] {
  if (!data) return [];
  if ('items' in data) return data.items;
  if ('pageParams' in data) return data.pages.flatMap((page) => page.items);
  return [];
}

export const workspacesQuery = (machineId: string) => ({
  queryKey: queryKeys.machine.workspaces(machineId),
  queryFn: () => workspaceService.listWorkspaces(machineId),
  select: selectWorkspaces,
  staleTime: 30_000,
});

export const useWorkspacesQuery = (options?: MachineQueryOptions) => {
  const machineId = options?.machineId ?? LOCAL_MACHINE_ID;
  const online = useMachineOnline(machineId);
  return useQuery({
    ...workspacesQuery(machineId),
    enabled: (options?.enabled ?? true) && online,
  });
};

export const useWorkspacesList = (options?: MachineQueryOptions): Workspace[] =>
  useWorkspacesQuery(options).data ?? EMPTY_WORKSPACES;

export const useWorkspaceResourcesQuery = (
  machineId: string,
  workspaceId: string | undefined,
  enabled = true,
) => {
  const online = useMachineOnline(machineId);
  return useQuery({
    queryKey: queryKeys.machine.workspaceResources(machineId, workspaceId),
    queryFn: () => workspaceService.getWorkspaceResources(machineId, workspaceId!),
    enabled: enabled && online && !!workspaceId,
    staleTime: 30_000,
  });
};

export const useCreateWorkspaceMutation = createMutation<Workspace, Error, CreateWorkspaceRequest>(
  (data) => workspaceService.createWorkspace(data),
  (queryClient) => {
    queryClient.invalidateQueries({ queryKey: queryKeys.machine.workspaces(LOCAL_MACHINE_ID) });
  },
);

export const useUpdateWorkspaceMutation = createMutation<
  Workspace,
  Error,
  { machineId: string; workspaceId: string; data: UpdateWorkspaceRequest }
>(
  ({ machineId, workspaceId, data }) =>
    workspaceService.updateWorkspace(machineId, workspaceId, data),
  (queryClient, _data, { machineId }) => {
    queryClient.invalidateQueries({ queryKey: queryKeys.machine.workspaces(machineId) });
    // Search results embed workspace_name, so a rename leaves a stale label
    // visible until the search query naturally refetches.
    queryClient.invalidateQueries({ queryKey: queryKeys.machine.chatsSearchAll(machineId) });
  },
);

export const useDeleteWorkspaceMutation = createMutation<
  void,
  Error,
  { machineId: string; workspaceId: string }
>(
  ({ machineId, workspaceId }) => workspaceService.deleteWorkspace(machineId, workspaceId),
  async (queryClient, _data, { machineId, workspaceId }) => {
    // Not every chat of the workspace is known here
    if (machineId === LOCAL_MACHINE_ID) savedChatsStorage.clear();
    const workspaceChats = [
      ...queryClient
        .getQueriesData<Chat | Chat[]>({ queryKey: queryKeys.chatAll })
        .flatMap(([, data]) => (Array.isArray(data) ? data : data ? [data] : [])),
      ...queryClient
        .getQueriesData<
          InfiniteData<PaginatedChats> | PaginatedChats | ChatSearchResponse
        >({ queryKey: queryKeys.machine.chats(machineId) })
        .flatMap(([, data]) => listedChats(data)),
    ].filter((chat) => chat.workspace_id === workspaceId);
    const workspaceChannels = [
      ...queryClient
        .getQueriesData<Channel>({ queryKey: queryKeys.channelAll })
        .flatMap(([, channel]) => (channel ? [channel] : [])),
      ...queryClient
        .getQueriesData<Channel[]>({ queryKey: queryKeys.channelsAll })
        .flatMap(([, channels]) => channels ?? []),
    ].filter((channel) => channel.workspace_id === workspaceId);
    const sandboxId =
      queryClient
        .getQueryData<PaginatedResponse<Workspace>>(queryKeys.machine.workspaces(machineId))
        ?.items.find((workspace) => workspace.id === workspaceId)?.sandbox_id ??
      workspaceChats[0]?.sandbox_id;
    if (sandboxId) {
      forgetWorkspace(
        sandboxId,
        workspaceChats.map((chat) => chat.id),
        workspaceChannels,
      );
    }

    const allCachedChats = queryClient.getQueriesData<Chat>({ queryKey: queryKeys.chatAll });
    for (const [, chat] of allCachedChats) {
      if (chat?.workspace_id === workspaceId) {
        queryClient.removeQueries({ queryKey: queryKeys.chat(chat.id) });
        queryClient.removeQueries({ queryKey: queryKeys.messages(chat.id) });
        queryClient.removeQueries({ queryKey: queryKeys.contextUsage(chat.id) });
        queryClient.removeQueries({ queryKey: queryKeys.subThreads(chat.id) });
      }
    }

    const cachedChannels = queryClient.getQueriesData<Channel>({ queryKey: queryKeys.channelAll });
    for (const [, channel] of cachedChannels) {
      if (channel?.workspace_id === workspaceId) {
        queryClient.removeQueries({ queryKey: queryKeys.channel(channel.id) });
        useChannelStore.getState().releaseChannel(channel.id);
      }
    }

    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.machine.workspaces(machineId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.machine.chats(machineId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.channelsAll }),
    ]);
  },
);
