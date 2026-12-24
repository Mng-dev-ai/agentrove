import type { Query, QueryClient } from '@tanstack/react-query';

// Replaces failed and unanswered requests of the queries on screen; answered ones are left alone.
// refetchQueries alone joins the request in flight when a query has no data yet, however long it hangs
export function restartUnansweredQueries(
  queryClient: QueryClient,
  matches: (query: Query) => boolean = () => true,
): Promise<void> {
  const filters = {
    type: 'active',
    predicate: (query: Query) =>
      (query.state.status !== 'success' ||
        query.state.fetchStatus !== 'idle' ||
        query.state.dataUpdatedAt === 0) &&
      matches(query),
  } as const;
  // Silent keeps the state, live writes included; the refetch takes over before anyone sees it
  void queryClient.cancelQueries(filters, { silent: true, revert: false });
  return queryClient.refetchQueries(filters);
}
