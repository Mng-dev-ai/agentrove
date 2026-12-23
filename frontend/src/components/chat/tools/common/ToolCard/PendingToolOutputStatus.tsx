import { Button } from '@/components/ui/primitives/Button/Button';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import type { PendingToolOutput } from './PendingToolOutputContext';
import styles from './PendingToolOutputStatus.module.scss';

export function PendingToolOutputStatus({ status, load }: PendingToolOutput) {
  if (status === 'idle' || status === 'loaded') return null;
  return (
    <div role="status" className={styles.status}>
      {status === 'loading' ? (
        <>
          <Spinner size="xs" />
          Loading…
        </>
      ) : (
        <>
          <span>
            {status === 'failed'
              ? "Couldn't load this step's output."
              : 'No saved output for this step.'}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={load}>
            Retry
          </Button>
        </>
      )}
    </div>
  );
}
