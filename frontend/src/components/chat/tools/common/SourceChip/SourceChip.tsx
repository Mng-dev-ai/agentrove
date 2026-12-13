import clsx from 'clsx';
import { Globe } from 'lucide-react';
import { FloatingTooltip } from '@/components/ui/FloatingTooltip/FloatingTooltip';
import { WebLink } from '@/components/ui/WebLink/WebLink';
import { faviconUrl } from '@/utils/favicon';
import styles from './SourceChip.module.scss';

interface SourceChipProps {
  source: { title: string; url: string };
  index: number;
}

export function SourceChip({ source, index }: SourceChipProps) {
  let domain = '';
  let favicon: string | null = null;

  try {
    const urlObj = new URL(source.url);
    domain = urlObj.hostname.replace('www.', '');
    favicon = faviconUrl(domain);
  } catch {
    domain = source.url;
  }

  return (
    <FloatingTooltip content={source.title} className={styles.tooltip}>
      <WebLink href={source.url} className={styles.chip}>
        <span className={styles.favicon}>
          {favicon ? (
            <img
              src={favicon}
              alt=""
              className={styles['favicon-img']}
              onError={(e) => {
                e.currentTarget.style.display = 'none';
                e.currentTarget.nextElementSibling?.classList.remove('hidden');
              }}
            />
          ) : null}
          <Globe className={clsx(styles.globe, favicon && 'hidden')} />
        </span>
        <span className={styles.domain}>{domain}</span>
        <span className={styles.index}>{index + 1}</span>
      </WebLink>
    </FloatingTooltip>
  );
}
