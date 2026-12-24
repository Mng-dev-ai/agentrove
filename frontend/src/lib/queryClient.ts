import { QueryClient, defaultShouldDehydrateQuery } from '@tanstack/react-query';
import type { Query } from '@tanstack/react-query';
import { createSyncStoragePersister } from '@tanstack/query-sync-storage-persister';
import type {
  PersistedClient,
  Persister,
  PersistQueryClientOptions,
} from '@tanstack/react-query-persist-client';
import { queryKeys } from '@/hooks/queries/queryKeys';
import { isHeaderTimeout } from '@/types/errors.types';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { isMobileApp } from '@/utils/platform';
import { authStorage, savedChatsStorage } from '@/utils/storage';

interface AccountPersistedClient extends PersistedClient {
  accountId: string | null;
}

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

const storagePersister = createSyncStoragePersister({
  storage: {
    getItem: (key) => window.localStorage.getItem(key),
    removeItem: (key) => window.localStorage.removeItem(key),
    // Checked at the throttled write: another tab may have signed out or switched accounts since.
    setItem: (key, value) => {
      authStorage.reload();
      if (!authStorage.getToken() || authStorage.hasAccountChanged()) return;
      window.localStorage.setItem(key, value);
    },
  },
  key: 'agentrove-query-cache',
});

const accountPersister: Persister = {
  persistClient: (client) => {
    const stamped: AccountPersistedClient = {
      ...client,
      accountId: authStorage.getPageAccountId(),
    };
    return storagePersister.persistClient(stamped);
  },
  restoreClient: async () => {
    await authStorage.hydrate();
    // Removes another account's copies even when no chat is opened.
    if (isMobileApp()) savedChatsStorage.read();
    const stored = storagePersister.restoreClient() as AccountPersistedClient | undefined;
    const accountId = authStorage.getPageAccountId();
    if (!stored || (accountId && stored.accountId === accountId)) return stored;
    await storagePersister.removeClient();
    return undefined;
  },
  removeClient: storagePersister.removeClient,
};

export const persistOptions: Omit<PersistQueryClientOptions, 'queryClient'> = {
  persister: accountPersister,
  dehydrateOptions: {
    shouldDehydrateQuery: shouldPersistQuery,
    // An action paused offline carries its variables, which can be a password.
    shouldDehydrateMutation: () => false,
  },
  // Bump on response-shape or key changes. v2 purges v1 that briefly cached settings (secrets).
  buster: 'v4',
};
