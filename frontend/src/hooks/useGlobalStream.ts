import { useEffect } from 'react';
import { useStreamStore } from '@/store/streamStore';
import { reconcileOrphan } from '@/utils/activeStreams';

interface UseGlobalStreamOptions {
  enabled?: boolean;
}

const STREAM_PRUNE_INTERVAL_MS = 5000;

// Interval reconcile: background sub-threads register metadata without an EventSource,
// so removeStream never fires for them — prune settled orphans so indicators clear.
export function useGlobalStream(options?: UseGlobalStreamOptions) {
  const enabled = options?.enabled ?? true;

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const pruneStaleStreams = async () => {
      const store = useStreamStore.getState();
      // Only orphans — pruning a live EventSource would tear down a foreground stream.
      const orphans = store.activeStreamMetadata.filter(
        (meta) => !store.getStreamByChat(meta.chatId),
      );

      await Promise.all(
        orphans.map((orphan) => reconcileOrphan(orphan, () => cancelled, 'useGlobalStream')),
      );
    };

    const initialTimeout = setTimeout(pruneStaleStreams, 500);
    const intervalId = setInterval(pruneStaleStreams, STREAM_PRUNE_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearTimeout(initialTimeout);
      clearInterval(intervalId);
    };
  }, [enabled]);
}
