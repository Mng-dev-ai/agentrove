export function reconcilePendingRequests<T extends { request_id: string }>(
  queue: T[],
  requests: T[],
  knownIds: Set<string>,
  accept?: (request: T) => boolean,
): T[] {
  const serverIds = new Set(requests.map((r) => r.request_id));
  // Ids known before the status request but gone locally were resolved while it was in flight.
  const kept = queue.filter((r) => serverIds.has(r.request_id) || !knownIds.has(r.request_id));
  const keptIds = new Set(kept.map((r) => r.request_id));
  const added = requests.filter(
    (r) => !keptIds.has(r.request_id) && !knownIds.has(r.request_id) && (!accept || accept(r)),
  );
  const nextQueue = [...kept, ...added];
  if (nextQueue.length === queue.length && nextQueue.every((r, i) => r === queue[i])) {
    return queue;
  }
  return nextQueue;
}
