import { Children, useState, type ReactNode } from 'react';
import { faviconUrl } from '@/utils/favicon';
import styles from './markdownComponents.module.scss';

// The icon shares a no-wrap span with the first character, so it never ends a line alone.
export function FaviconLabel({ host, children }: { host: string; children: ReactNode }) {
  const [failed, setFailed] = useState(false);
  if (failed) return children;
  const icon = (
    <img src={faviconUrl(host)} alt="" className={styles.favicon} onError={() => setFailed(true)} />
  );
  const [first, ...rest] = Children.toArray(children);
  if (typeof first !== 'string' || first === '') {
    return (
      <>
        {icon}
        {children}
      </>
    );
  }
  const head = [...first][0];
  return (
    <>
      <span className={styles['favicon-head']}>
        {icon}
        {head}
      </span>
      {first.slice(head.length)}
      {rest}
    </>
  );
}
