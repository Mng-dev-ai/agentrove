import { useEffect, useRef } from 'react';
import {
  MachineSelect,
  RemoteSettingsPending,
} from '@/components/settings/MachineSettings/MachineSettings';
import { Label } from '@/components/ui/primitives/Label/Label';
import { Textarea } from '@/components/ui/primitives/Textarea/Textarea';
import { useDraftField } from '@/hooks/useDraftField';
import { useMachineSettings } from '@/hooks/useMachineSettings';
import styles from './InstructionsSettingsTab.module.scss';

interface InstructionsFieldProps {
  instructions: string;
  onPersist: (value: string) => void;
  onFocus: () => void;
}

function InstructionsField({ instructions, onPersist, onFocus }: InstructionsFieldProps) {
  const { draft, setDraft, handleBlur } = useDraftField(instructions, onPersist);
  const handleBlurRef = useRef(handleBlur);
  handleBlurRef.current = handleBlur;
  useEffect(() => () => handleBlurRef.current(), []);

  return (
    <Textarea
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={onFocus}
      onBlur={handleBlur}
      placeholder="Enter custom instructions for how the AI should behave, respond, or approach tasks..."
      rows={8}
      className={styles.textarea}
    />
  );
}

export function InstructionsSettingsTab() {
  const { machineOptions, machine, selectMachine, settings, load, persist } = useMachineSettings();

  return (
    <div className={styles.instructions}>
      <div>
        <h2 className={styles.title}>Custom Instructions</h2>
        <p className={styles.description}>
          These instructions will be added to every conversation with the AI.
        </p>
      </div>
      <div className={styles.fields}>
        {machineOptions.length > 1 && (
          <MachineSelect options={machineOptions} value={machine.id} onChange={selectMachine} />
        )}
        <div>
          <Label className={styles.label}>Instructions for the AI assistant</Label>
          {settings ? (
            <InstructionsField
              key={machine.id}
              instructions={settings.custom_instructions || ''}
              onPersist={(value) => persist({ custom_instructions: value || null })}
              onFocus={() => selectMachine(machine.id)}
            />
          ) : (
            <RemoteSettingsPending load={load} />
          )}
        </div>
      </div>
    </div>
  );
}
