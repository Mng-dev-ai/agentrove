import { useEffect } from 'react';
import { logger } from '@/utils/logger';
import { registerActiveStreams } from '@/utils/activeStreams';
import { chatService } from '@/services/chatService';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';

// One bulk restore against the backend's in-process registry — no per-chat status fan-out.
export function useLocalStreamRestoration({ enabled }: { enabled: boolean }) {
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;

    const restore = async () => {
      const streams = await chatService.getActiveStreams(LOCAL_MACHINE_ID);
      if (!cancelled) registerActiveStreams(streams);
    };

    restore().catch((error) => {
      logger.error('Stream restoration failed', 'useLocalStreamRestoration', error);
    });

    return () => {
      cancelled = true;
    };
  }, [enabled]);
}
