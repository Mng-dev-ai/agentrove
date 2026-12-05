import { Label } from '@/components/ui/primitives/Label/Label';
import { Select } from '@/components/ui/primitives/Select/Select';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { LoadErrorState } from '@/components/ui/shared/LoadErrorState/LoadErrorState';
import type { ListLoadState } from '@/hooks/queries/listLoad';
import styles from './MachineSettings.module.scss';

interface MachineSelectProps {
  options: { id: string; name: string }[];
  value: string;
  onChange: (machineId: string) => void;
}

export function MachineSelect({ options, value, onChange }: MachineSelectProps) {
  return (
    <div>
      <Label className={styles.label}>Machine</Label>
      <Select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={styles.select}
        aria-label="Machine"
      >
        {options.map((machine) => (
          <option key={machine.id} value={machine.id}>
            {machine.name}
          </option>
        ))}
      </Select>
    </div>
  );
}

export function RemoteSettingsPending({ load }: { load: ListLoadState }) {
  return load.loadFailed ? (
    <LoadErrorState variant="inline" message="Couldn't load settings" load={load} />
  ) : (
    <div className={styles.loading}>
      <Spinner size="md" />
    </div>
  );
}
