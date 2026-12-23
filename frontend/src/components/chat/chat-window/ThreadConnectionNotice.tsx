import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { useServerReachability } from '@/hooks/queries/useAuthQueries';
import { useChatContext } from '@/hooks/useChatContext';
import type { ThreadRead } from '@/hooks/useChatData';
import { useChatMachineId } from '@/store/machineOrigin';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import styles from './ThreadConnectionNotice.module.scss';

const CONNECTING_DELAY_MS = 2000;

const NOTICE_TEXT = {
  outdated: "Couldn't refresh this chat",
  unloaded: "Couldn't load this chat",
  modelless: "Couldn't load the models",
  truncated: "Couldn't load older messages",
};

export function ThreadConnectionNotice({
  threadRead,
  hasMessages,
}: {
  threadRead: ThreadRead;
  hasMessages: boolean;
}) {
  const { status, isRetrying, retry } = threadRead;
  const { isUnreachable } = useServerReachability();
  const isLocal = useChatMachineId(useChatContext().chatId) === LOCAL_MACHINE_ID;
  const [isSlow, setIsSlow] = useState(false);

  useEffect(() => {
    if (status !== 'waiting') return;
    const timer = setTimeout(() => setIsSlow(true), CONNECTING_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setIsSlow(false);
    };
  }, [status]);

  // The unreachable banner already says so, and its Retry refetches this chat too
  if (isUnreachable && isLocal) return null;
  if (status === 'waiting' && isSlow) {
    return (
      <div className={styles.notice} role="status">
        Connecting…
      </div>
    );
  }
  if (status === 'waiting' || status === 'answered') return null;
  if (status === 'unloaded' && !hasMessages) return null;
  return (
    <div className={styles.notice} role="status">
      <span>{NOTICE_TEXT[status]}</span>
      <Button variant="outline" size="sm" isLoading={isRetrying} onClick={() => void retry()}>
        Retry
      </Button>
    </div>
  );
}
