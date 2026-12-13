import { use, useEffect, type KeyboardEvent, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import toast from 'react-hot-toast';
import clsx from 'clsx';
import { Button } from '@/components/ui/primitives/Button/Button';
import { Link, type LinkProps } from '@/components/ui/primitives/Link/Link';
import menuStyles from '@/components/ui/FilterMenu/FilterMenu.module.scss';
import { DROPDOWN_MARGIN } from '@/config/constants';
import { BrowserLinkTargetContext } from '@/contexts/BrowserLinkTargetContext';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { useMachineCapability } from '@/hooks/queries/useMachineQueries';
import { useAnchoredPanel } from '@/hooks/useAnchoredPanel';
import { sandboxMachineId } from '@/store/machineOrigin';
import { useUIStore } from '@/store/uiStore';
import { openExternalUrl } from '@/utils/openExternal';
import { webLinkHost } from '@/utils/webLink';
import styles from './WebLink.module.scss';

const MENU_GAP = 4;

function menuPosition(trigger: DOMRect, panel: DOMRect) {
  const below = trigger.bottom + MENU_GAP;
  const fitsBelow = below + panel.height <= window.innerHeight - DROPDOWN_MARGIN;
  return {
    top: fitsBelow ? below : Math.max(DROPDOWN_MARGIN, trigger.top - MENU_GAP - panel.height),
    left: Math.max(
      DROPDOWN_MARGIN,
      Math.min(trigger.left, window.innerWidth - panel.width - DROPDOWN_MARGIN),
    ),
  };
}

async function copyLink(href: string) {
  try {
    await navigator.clipboard.writeText(href);
    toast.success('Link copied');
  } catch {
    toast.error('Failed to copy link');
  }
}

function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  const index = items.findIndex((item) => item === document.activeElement);
  const step = e.key === 'ArrowDown' ? 1 : -1;
  const next = index === -1 ? (step === 1 ? 0 : items.length - 1) : index + step;
  items[(next + items.length) % items.length]?.focus();
}

interface WebLinkMenuProps {
  href: string;
  panelRef: RefObject<HTMLDivElement | null>;
  pos: { top: number; left: number };
  onDone: () => void;
}

function WebLinkMenu({ href, panelRef, pos, onDone }: WebLinkMenuProps) {
  const chat = use(ChatContext);
  const target = use(BrowserLinkTargetContext) ?? chat;
  const chatId = target?.chatId;
  const sandboxId = target?.sandboxId;
  const browserSupported = useMachineCapability(sandboxMachineId(sandboxId), 'workspace_browser');

  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
  }, [panelRef]);

  const run = (action: () => void) => {
    onDone();
    action();
  };

  return (
    <div
      ref={panelRef}
      role="menu"
      tabIndex={-1}
      className={clsx(menuStyles.panel, styles.menu)}
      style={{ top: pos.top, left: pos.left }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onDone();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          moveFocus(e);
        }
      }}
    >
      {chatId && sandboxId && browserSupported !== false && (
        <Button
          variant="unstyled"
          role="menuitem"
          className={styles.item}
          onClick={() => run(() => useUIStore.getState().openUrlInBrowser(chatId, href))}
        >
          Open in integrated browser
        </Button>
      )}
      <Button
        variant="unstyled"
        role="menuitem"
        className={styles.item}
        onClick={() => run(() => void openExternalUrl(href))}
      >
        Open in system browser
      </Button>
      <Button
        variant="unstyled"
        role="menuitem"
        className={styles.item}
        onClick={() => run(() => void copyLink(href))}
      >
        Copy Link
      </Button>
    </div>
  );
}

type WebLinkProps = Omit<LinkProps, 'href' | 'ref' | 'variant'> & { href: string };

// A link whose click opens a menu; modifier clicks keep the browser's own handling. Only
// http(s) URLs get the menu: its actions must never hand another scheme to an opener.
export function WebLink({ href, children, ...props }: WebLinkProps) {
  const menu = useAnchoredPanel<HTMLAnchorElement>(menuPosition);
  const { isOpen, close, triggerRef } = menu;

  // A scroll that moves the link detaches the fixed menu from it.
  useEffect(() => {
    if (!isOpen) return;
    const handleScroll = (e: Event) => {
      if ((e.target as Node).contains(triggerRef.current)) close();
    };
    window.addEventListener('scroll', handleScroll, true);
    return () => window.removeEventListener('scroll', handleScroll, true);
  }, [isOpen, close, triggerRef]);

  if (!webLinkHost(href)) {
    return (
      <Link {...props} href={href} variant="unstyled" target="_blank" rel="noopener noreferrer">
        {children}
      </Link>
    );
  }

  return (
    <>
      <Link
        {...props}
        ref={triggerRef}
        href={href}
        variant="unstyled"
        target="_blank"
        rel="noopener noreferrer"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey) return;
          e.preventDefault();
          menu.toggle();
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!isOpen) menu.toggle();
        }}
        onKeyDown={(e) => {
          if (e.key !== ' ') return;
          e.preventDefault();
          menu.toggle();
        }}
      >
        {children}
      </Link>
      {isOpen &&
        createPortal(
          <WebLinkMenu
            href={href}
            panelRef={menu.panelRef}
            pos={menu.pos}
            onDone={() => {
              close();
              triggerRef.current?.focus({ preventScroll: true });
            }}
          />,
          document.body,
        )}
    </>
  );
}
