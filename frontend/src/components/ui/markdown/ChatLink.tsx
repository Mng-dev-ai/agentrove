import type { AnchorHTMLAttributes } from 'react';
import { useNavigate } from 'react-router-dom';
import { Link } from '../primitives/Link/Link';
import styles from './markdownComponents.module.scss';

export const CHAT_LINK_RE = /^\/chat\/[0-9a-f-]+$/i;

const CHAT_UUID_PATH_RE =
  /^\/chat\/([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})$/;

export function ChatLink({
  href,
  className,
  children,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const navigate = useNavigate();
  const path = href.toLowerCase().replace(CHAT_UUID_PATH_RE, '/chat/$1-$2-$3-$4-$5');
  return (
    <Link
      {...props}
      href={path}
      variant="unstyled"
      className={className ?? styles.link}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        navigate(path);
      }}
    >
      {children}
    </Link>
  );
}
