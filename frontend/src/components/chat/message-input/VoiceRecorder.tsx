import { Mic, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import { useUploadLimits } from '@/hooks/queries/useMachineQueries';
import type { VoiceRecorderControls } from '@/hooks/useVoiceRecorder';
import styles from './VoiceRecorder.module.scss';

interface VoiceRecorderProps {
  recorder: VoiceRecorderControls;
  machineId: string;
  disabled: boolean;
}

function formatElapsed(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

export function VoiceRecorder({ recorder, machineId, disabled }: VoiceRecorderProps) {
  const { state, start, stop, cancel } = recorder;
  const { allowedFileTypes } = useUploadLimits(machineId);

  if (state.status === 'idle') {
    if (!allowedFileTypes.includes('audio/mpeg')) return null;
    return (
      <Button
        type="button"
        variant="unstyled"
        onClick={start}
        disabled={disabled}
        className={styles.button}
        aria-label="Record voice message"
      >
        <Mic className={styles.icon} />
      </Button>
    );
  }

  return (
    <div className={styles.recorder}>
      <Button
        type="button"
        variant="unstyled"
        onClick={cancel}
        className={styles.button}
        aria-label="Cancel recording"
      >
        <X className={styles.icon} />
      </Button>
      {state.status === 'recording' && (
        <>
          <span role="timer" aria-label="Recording time" className={styles.timer}>
            {formatElapsed(state.seconds)}
          </span>
          <Button
            type="button"
            variant="unstyled"
            onClick={stop}
            className={styles.button}
            aria-label="Stop recording"
          >
            <Square className={styles.icon} />
          </Button>
        </>
      )}
    </div>
  );
}
