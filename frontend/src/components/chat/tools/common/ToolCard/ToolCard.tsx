import React, { memo, useContext, useEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { Button } from '@/components/ui/primitives/Button/Button';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import { ChevronRight } from 'lucide-react';
import type { ToolEventStatus } from '@/types/tools.types';
import { statusIndicator } from '../statusIndicator';
import { PendingToolOutputContext } from './PendingToolOutputContext';
import { PendingToolOutputStatus } from './PendingToolOutputStatus';
import toolText from '../toolText.module.scss';
import styles from './ToolCard.module.scss';

type ToolCardTitle = string | ((status: ToolEventStatus) => string);

type Content = React.ReactNode | string | null | undefined;

interface ToolCardProps {
  icon: React.ReactNode;
  status: ToolEventStatus;
  title: ToolCardTitle;
  actions?: React.ReactNode;
  error?: Content;
  statusDetail?: Content;
  // Stands in for the whole card until the user has toggled its row.
  image?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  defaultExpanded?: boolean;
}

export const ToolCard = memo(function ToolCard({
  icon,
  status,
  title,
  actions,
  error,
  statusDetail,
  image,
  children,
  className = '',
  defaultExpanded = false,
}: ToolCardProps) {
  const pendingOutput = useContext(PendingToolOutputContext);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const expanded = toggled ?? defaultExpanded;
  const triggerRef = useRef<HTMLButtonElement>(null);
  // The output can turn out to be missing after the user opened the row.
  useEffect(() => {
    if (toggled && pendingOutput?.status === 'idle') pendingOutput.load();
  }, [toggled, pendingOutput]);

  if (image && toggled === null) return image;

  const resolvedTitle = typeof title === 'function' ? title(status) : title;

  const hasDetailsError = status === 'failed' && error;
  const hasDetails = Boolean(children) || Boolean(image) || Boolean(hasDetailsError);
  const hasExpandableContent = hasDetails || pendingOutput !== null;
  const showChildren = !hasExpandableContent || expanded;
  const details =
    hasDetails || (pendingOutput && pendingOutput.status !== 'idle') ? (
      <div className={styles.details}>
        <PendingToolOutputContext value={null}>{children}</PendingToolOutputContext>
        {image}
        {pendingOutput && (
          <PendingToolOutputStatus
            status={pendingOutput.status}
            load={() => {
              // Retry unmounts while loading; the row is the nearest control that stays.
              triggerRef.current?.focus({ preventScroll: true });
              pendingOutput.load();
            }}
            isBlank={!hasDetails}
          />
        )}
        {hasDetailsError &&
          (React.isValidElement(error) ? (
            error
          ) : (
            <pre className={toolText['error-pre']}>{error}</pre>
          ))}
      </div>
    ) : null;

  const header = (
    <div className={styles.header}>
      <div className={styles['icon-wrap']}>{icon}</div>
      <FloatingTooltip content={resolvedTitle} className={styles['tooltip-wrap']}>
        <span className={styles.title}>{resolvedTitle}</span>
      </FloatingTooltip>
      {statusIndicator[status]}
      {hasExpandableContent && (
        <ChevronRight className={clsx(styles.chevron, expanded && styles['chevron--expanded'])} />
      )}
    </div>
  );

  const meta =
    statusDetail &&
    (React.isValidElement(statusDetail) ? (
      statusDetail
    ) : (
      <p className={styles.meta}>{statusDetail}</p>
    ));

  return (
    // literal `tool-card` is a stable global hook so child actions (OpenInEditorButton,
    // AgentTool's open button) can reveal on card hover across module boundaries.
    <div className={clsx('tool-card', className)}>
      <div className={styles.row}>
        {hasExpandableContent ? (
          <Button
            ref={triggerRef}
            variant="unstyled"
            type="button"
            onClick={() => {
              if (!expanded) pendingOutput?.load();
              setToggled(!expanded);
            }}
            className={styles.trigger}
            aria-expanded={expanded}
          >
            {header}
          </Button>
        ) : (
          <div className={styles.static}>{header}</div>
        )}
        {actions}
      </div>
      {meta}
      {showChildren && details}
    </div>
  );
});
