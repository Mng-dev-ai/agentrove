import { QueryClient, defaultShouldDehydrateQuery } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { createSyncStoragePersister } from '@tanstack/query-sync-storage-persister';
import type { PersistQueryClientOptions } from '@tanstack/react-query-persist-client';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { isHeaderTimeout } from '@/types/errors.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60 * 5, // 5 minutes
      gcTime: 1000 * 60 * 2, // 2 minutes
      // The user already waited the whole header timeout; a silent retry would double it
      retry: (failureCount, error) => failureCount < 1 && !isHeaderTimeout(error),
      refetchOnWindowFocus: false,
    },
  },
});

// First-paint only (chats, remote channels, workspaces, user). Skip messages/diffs (quota) and settings (secrets).
function shouldPersistQuery(query: Query): boolean {
  if (!defaultShouldDehydrateQuery(query)) return false;
  const key = query.queryKey;
  if (key[0] === queryKeys.auth.user) return true;
  if (key[0] === queryKeys.channelsAll[0] && key[1] !== LOCAL_MACHINE_ID) return true;
  if (key[0] !== 'machine') return false;
  if (key[1] === LOCAL_MACHINE_ID && key[2] === 'workspaces' && key.length === 3) return true;
  if (key[1] === LOCAL_MACHINE_ID && key[2] === 'chats' && key[3] === 'infinite') return true;
  return key[2] === 'chats' && key[3] === 'page';
}

export const persistOptions: Omit<PersistQueryClientOptions, 'queryClient'> = {
  persister: createSyncStoragePersister({
    storage: window.localStorage,
    key: 'agentrove-query-cache',
  }),
  dehydrateOptions: { shouldDehydrateQuery: shouldPersistQuery },
  // Bump on response-shape or key changes. v2 purges v1 that briefly cached settings (secrets).
  buster: 'v4',
};
