import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useQueryClient } from '@tanstack/react-query';
import { Header } from '@/components/layout/Header/Header';
import { TitleBar } from '@/components/layout/TitleBar/TitleBar';
import { NewThreadModal } from '@/components/layout/NewThreadModal/NewThreadModal';
import { Link } from '@/components/ui/primitives/Link/Link';
import { Button } from '@/components/ui/primitives/Button/Button';
import { KeyboardTraceOverlay } from '@/components/dev/KeyboardTraceOverlay';
import { useCurrentUserQuery } from '@/hooks/queries/useAuthQueries';
import { LayoutContext, type LayoutContextValue } from './layoutState';
import { useUIStore } from '@/store/uiStore';
import { useSwipeGesture } from '@/hooks/useSwipeGesture';
import { useIsMobile } from '@/hooks/useIsMobile';
import { isNativeKeyboardActive, subscribeNativeKeyboard } from '@/utils/nativeKeyboard';
import { isMobileApp } from '@/utils/platform';
import styles from './Layout.module.scss';

function useSidebarWidthVar() {
  useEffect(() => {
    const apply = (width: number) => {
      document.documentElement.style.setProperty('--sidebar-width', `${width}px`);
    };
    apply(useUIStore.getState().sidebarWidth);
    return useUIStore.subscribe((state, prev) => {
      if (state.sidebarWidth !== prev.sidebarWidth) apply(state.sidebarWidth);
    });
  }, []);
}

// iOS keeps the layout viewport and dvh under the keyboard and scrolls the document to
// the focused field instead; sizing the shell to the visual viewport keeps it in place.
function useVisualViewportHeightVar() {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement.style;
    const sync = () => {
      if (isNativeKeyboardActive()) {
        root.removeProperty('--app-height');
        root.removeProperty('--safe-area-bottom');
        return;
      }
      // WKWebView shrinks innerHeight with the keyboard; the root's clientHeight stays put.
      const keyboardOpen =
        viewport.scale === 1 && document.documentElement.clientHeight - viewport.height > 1;
      if (keyboardOpen) {
        root.setProperty('--app-height', `${viewport.height}px`);
        root.setProperty('--safe-area-bottom', '0px');
        window.scrollTo(0, 0);
      } else {
        root.removeProperty('--app-height');
        root.removeProperty('--safe-area-bottom');
      }
    };
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    const unsubscribe = subscribeNativeKeyboard(sync);
    return () => {
      unsubscribe();
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      root.removeProperty('--app-height');
      root.removeProperty('--safe-area-bottom');
    };
  }, []);
}

function MobileSidebarOverlay() {
  const sidebarOpen = useUIStore((state) => state.sidebarOpen);

  if (!sidebarOpen) return null;

  return (
    <div
      className={styles.overlay}
      onClick={() => useUIStore.getState().setSidebarOpen(false)}
      aria-hidden="true"
    />
  );
}

function ServerUnreachableBanner() {
  const queryClient = useQueryClient();
  // Disabled observer: reads the auth query AppContent owns without triggering fetches.
  const { dataUpdatedAt, errorUpdatedAt, isFetching } = useCurrentUserQuery({ enabled: false });

  if (errorUpdatedAt <= dataUpdatedAt) return null;

  return (
    <div className={styles['offline-banner']} role="status">
      <span>Can&apos;t connect to the server</span>
      <Button
        variant="outline"
        size="sm"
        isLoading={isFetching}
        onClick={() => void queryClient.refetchQueries({ type: 'active' })}
      >
        Retry
      </Button>
    </div>
  );
}

export interface LayoutProps {
  children: ReactNode;
  isAuthPage?: boolean;
}

export function Layout({ children, isAuthPage = false }: LayoutProps) {
  const [sidebarContent, setSidebarContent] = useState<ReactNode | null>(null);
  const sidebarOpen = useUIStore((state) => state.sidebarOpen);
  const isMobile = useIsMobile();
  // Desktop-only gating lives in CSS (media query on main--pushed) so the push
  // can never disagree with the scrim/titlebar when JS isMobile state goes stale
  const shouldPushContent = !!sidebarContent && sidebarOpen;

  useSidebarWidthVar();
  useVisualViewportHeightVar();

  useSwipeGesture({
    onSwipeRight: () => useUIStore.getState().setSidebarOpen(true),
    onSwipeLeft: () => sidebarOpen && useUIStore.getState().setSidebarOpen(false),
    enabled: isMobile && !!sidebarContent,
  });

  const setSidebar = useCallback((content: ReactNode | null) => {
    setSidebarContent(content);
  }, []);

  const contextValue = useMemo<LayoutContextValue>(
    () => ({
      sidebar: sidebarContent,
      setSidebar,
    }),
    [setSidebar, sidebarContent],
  );

  return (
    <LayoutContext.Provider value={contextValue}>
      <div className={styles.layout}>
        <Link
          href="#main-content"
          variant="unstyled"
          className={clsx('sr-only', styles['skip-link'])}
        >
          Skip to main content
        </Link>
        <TitleBar />
        {isAuthPage && <Header />}
        <ServerUnreachableBanner />

        <div className={styles.body}>
          {sidebarContent && <MobileSidebarOverlay />}

          {sidebarContent ? <div className={styles['sidebar-slot']}>{sidebarContent}</div> : null}

          <main
            id="main-content"
            className={clsx(styles.main, shouldPushContent && styles['main--pushed'])}
          >
            {children}
          </main>
        </div>
        <NewThreadModal />
        {isMobileApp() && <KeyboardTraceOverlay />}
      </div>
    </LayoutContext.Provider>
  );
}
