import { Plus, X } from 'lucide-react';
import { Button } from '@/components/ui/primitives/Button/Button';
import styles from './PaneTabStrip.module.scss';

export interface PaneTab {
  id: string;
  label: string;
  title?: string;
}

interface PaneTabStripProps {
  tabs: PaneTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onAdd: () => void;
  closeLabel: string;
  addLabel: string;
  disabled?: boolean;
}

export function PaneTabStrip({
  tabs,
  activeId,
  onSelect,
  onClose,
  onAdd,
  closeLabel,
  addLabel,
  disabled,
}: PaneTabStripProps) {
  return (
    <div className={styles.tablist} role="tablist">
      {tabs.map((tab) => (
        <Button
          variant="unstyled"
          key={tab.id}
          className={styles.tab}
          onClick={() => onSelect(tab.id)}
          disabled={disabled}
          role="tab"
          aria-selected={tab.id === activeId}
          title={tab.title}
        >
          <span className={styles['tab-label']}>{tab.label}</span>
          {tabs.length > 1 && (
            <span
              className={styles['tab-close']}
              onClick={(e) => {
                e.stopPropagation();
                onClose(tab.id);
              }}
              role="button"
              aria-label={closeLabel}
            >
              <X className={styles['tab-close-icon']} />
            </span>
          )}
        </Button>
      ))}
      <Button
        variant="unstyled"
        className={styles['tab-add']}
        onClick={onAdd}
        disabled={disabled}
        aria-label={addLabel}
      >
        <Plus className={styles['tab-add-icon']} />
      </Button>
    </div>
  );
}
