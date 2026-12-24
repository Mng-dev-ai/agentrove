import { Button } from '@/components/ui/primitives/Button/Button';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import type { PendingToolOutput } from './PendingToolOutputContext';
import styles from './PendingToolOutputStatus.module.scss';

interface PendingToolOutputStatusProps extends PendingToolOutput {
  // The loaded output left the card with nothing to show.
  isBlank?: boolean;
}

export function PendingToolOutputStatus({ status, load, isBlank }: PendingToolOutputStatusProps) {
  if (status === 'idle' || (status === 'loaded' && !isBlank)) return null;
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
          {status !== 'loaded' && (
            <Button type="button" variant="outline" size="sm" onClick={load}>
              Retry
            </Button>
          )}
        </>
      )}
    </div>
  );
}
