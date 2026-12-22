import type { ReactNode } from 'react';
import { Download } from 'lucide-react';
import { resolveChatClient } from '@/lib/api';
import { downloadAttachmentFile } from '@/utils/file';
import { logger } from '@/utils/logger';
import { Button } from '../primitives/Button/Button';
import styles from './MediaChip.module.scss';

interface MediaChipProps {
  leading: ReactNode;
  source: string | File;
  filename: string;
  chatId?: string;
  trailing?: ReactNode;
  children: ReactNode;
}

export function MediaChip({
  leading,
  source,
  filename,
  chatId,
  trailing,
  children,
}: MediaChipProps) {
  const handleDownload = () => {
    downloadAttachmentFile(source, filename, resolveChatClient(chatId)).catch((error: unknown) =>
      logger.error('File download failed', 'MediaChip', error),
    );
  };

  return (
    <div className={styles.chip}>
      <div className={styles.header}>
        {leading}
        <span className={styles.name} title={filename}>
          {filename}
        </span>
        {trailing ?? (
          <Button
            type="button"
            variant="unstyled"
            onClick={handleDownload}
            className={styles.download}
            aria-label={`Download ${filename}`}
          >
            <Download className={styles['download-glyph']} />
          </Button>
        )}
      </div>
      {children}
    </div>
  );
}

interface MediaChipErrorProps {
  message: string;
  action?: { label: string; onClick: () => void };
}

export function MediaChipError({ message, action }: MediaChipErrorProps) {
  return (
    <div className={styles.error} role="alert">
      <span>{message}</span>
      {action && (
        <Button type="button" variant="unstyled" onClick={action.onClick} className={styles.action}>
          {action.label}
        </Button>
      )}
    </div>
  );
}
