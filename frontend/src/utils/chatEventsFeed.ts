import { AuthEventSource } from '@/services/authEventSource';
import { logger } from '@/utils/logger';

const REOPEN_DELAY_MS = 15_000;

// Chat lifecycle SSE: AuthEventSource retries transients but treats HTTP errors
// as fatal CLOSED — reopen via createSource.
// No server-side replay, so successful open after any failure calls onResync.
export function subscribeChatEventsFeed(options: {
  createSource: () => Promise<AuthEventSource>;
  onChatEvent: (event: MessageEvent) => void;
  onResync: () => void;
  resyncOnOpen: boolean;
  logContext: string;
}): () => void {
  const { createSource, onChatEvent, onResync, resyncOnOpen, logContext } = options;
  let source: AuthEventSource | undefined;
  let cancelled = false;
  let opening = false;
  // Undefined whenever no reopen is scheduled.
  let retryTimer: number | undefined;
  let needsResync = resyncOnOpen;

  const scheduleReopen = () => {
    if (cancelled || retryTimer !== undefined) return;
    retryTimer = window.setTimeout(() => {
      retryTimer = undefined;
      openFeed();
    }, REOPEN_DELAY_MS);
  };

  const openFeed = () => {
    opening = true;
    createSource()
      .then((eventSource) => {
        opening = false;
        if (cancelled) {
          eventSource.close();
          return;
        }
        source = eventSource;
        // Custom event names hit the generic EventTarget overload, which takes Event.
        source.addEventListener('chat_event', (event: Event) => onChatEvent(event as MessageEvent));
        source.addEventListener('stall', () => {
          if (source !== eventSource) return;
          needsResync = true;
        });
        source.onopen = () => {
          if (needsResync) {
            needsResync = false;
            onResync();
          }
        };
        source.onerror = () => {
          if (source !== eventSource) return;
          // Gaps include transient drops retried natively (never hit CLOSED).
          needsResync = true;
          if (eventSource.readyState !== AuthEventSource.CLOSED) return;
          scheduleReopen();
        };
      })
      .catch((error: unknown) => {
        opening = false;
        logger.error('Chat events stream failed to open', logContext, error);
        needsResync = true;
        scheduleReopen();
      });
  };

  const wake = () => {
    if (document.visibilityState !== 'visible' || !navigator.onLine || opening) return;
    if (retryTimer !== undefined) {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      openFeed();
      return;
    }
    if (!source?.stalled) return;
    source.close();
    source = undefined;
    needsResync = true;
    openFeed();
  };

  window.addEventListener('online', wake);
  document.addEventListener('visibilitychange', wake);
  openFeed();

  return () => {
    cancelled = true;
    window.removeEventListener('online', wake);
    document.removeEventListener('visibilitychange', wake);
    window.clearTimeout(retryTimer);
    source?.close();
  };
}
