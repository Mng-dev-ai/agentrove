import type { Query, QueryClient } from '@tanstack/react-query';

// refetchQueries alone joins the request in flight when a query has no data yet, however long it hangs
export function restartActiveQueries(
  queryClient: QueryClient,
  predicate?: (query: Query) => boolean,
): Promise<void> {
  const filters = { type: 'active', predicate } as const;
  // Silent keeps the state, live writes included; the refetch takes over before anyone sees it
  void queryClient.cancelQueries(filters, { silent: true, revert: false });
  return queryClient.refetchQueries(filters);
}
