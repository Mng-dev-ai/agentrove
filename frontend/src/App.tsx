import { BrowserRouter, Navigate, Routes, Route, useLocation } from 'react-router-dom';
import { useEffect, useLayoutEffect, useState, useSyncExternalStore, Suspense } from 'react';
import { createPortal } from 'react-dom';
import { useQueryClient } from '@tanstack/react-query';
import { lazyNamed } from '@/utils/lazyNamed';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useDesktopZoom } from '@/hooks/useDesktopZoom';
import { useAppBadge } from '@/hooks/useAppBadge';
import { Toaster } from 'react-hot-toast';
import { useAuthStore } from '@/store/authStore';
import {
  launchChannelId,
  launchChatId,
  releaseLaunchGateAfter,
  useLaunchGateStore,
  useLaunchSettled,
} from '@/store/launchGateStore';
import { useOnlineRemoteMachineIds } from '@/store/machineStore';
import { useAppliedPalette, useResolvedTheme } from '@/hooks/useResolvedTheme';
import { useUIStore } from '@/store/uiStore';
import { useCurrentUserQuery } from '@/hooks/queries/useAuthQueries';
import { prefetchChannelOpen, prefetchChatOpen } from '@/hooks/queries/useChatQueries';
import { LoadingScreen } from '@/components/ui/LoadingScreen/LoadingScreen';
import { useGlobalStream } from '@/hooks/useGlobalStream';
import { useLocalStreamRestoration } from '@/hooks/useLocalStreamRestoration';
import { useChatEvents } from '@/hooks/useChatEvents';
import { useRemoteMachineSync } from '@/hooks/useRemoteMachineSync';
import { useMachineStatusPolling } from '@/hooks/useMachineStatusPolling';
import { followMachinesFromOtherTabs } from '@/services/machineActions';
import { authService } from '@/services/authService';
import { toasterConfig } from '@/config/toaster';
import { AuthRoute } from '@/components/routes/AuthRoute/AuthRoute';
import { apiClient, setApiPort } from '@/lib/api';
import { isTauri, invoke } from '@tauri-apps/api/core';
import { isDesktopApp, isMobileApp } from '@/utils/platform';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { authStorage } from '@/utils/storage';
import { useNotificationPermissionPrompt } from '@/hooks/useNotificationPermissionPrompt';
import { usePushNotifications } from '@/hooks/usePushNotifications';
import { isPairingHash } from '@/utils/machineUrl';
import { PALETTE_TOKENS } from '@/utils/theme';
import { attachDesktopUpdate } from '@/services/desktopUpdateService';
import { DesktopDragRegion } from '@/components/layout/TitleBar/TitleBar';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary/ErrorBoundary';
import styles from './App.module.scss';

const importHomePage = () => import('@/pages/HomePage/HomePage');
const importChatPage = () => import('@/pages/ChatPage/ChatPage');
const importChannelPage = () => import('@/pages/ChannelPage/ChannelPage');

const HomePage = lazyNamed(importHomePage, 'HomePage');
const ChatPage = lazyNamed(importChatPage, 'ChatPage');
const ChannelPage = lazyNamed(importChannelPage, 'ChannelPage');
const InboxPage = lazyNamed(() => import('@/pages/InboxPage/InboxPage'), 'InboxPage');
const LoginPage = lazyNamed(() => import('@/pages/LoginPage/LoginPage'), 'LoginPage');
const SignupPage = lazyNamed(() => import('@/pages/SignupPage/SignupPage'), 'SignupPage');
const EmailVerificationPage = lazyNamed(
  () => import('@/pages/EmailVerificationPage/EmailVerificationPage'),
  'EmailVerificationPage',
);
const ForgotPasswordPage = lazyNamed(
  () => import('@/pages/ForgotPasswordPage/ForgotPasswordPage'),
  'ForgotPasswordPage',
);
const ResetPasswordPage = lazyNamed(
  () => import('@/pages/ResetPasswordPage/ResetPasswordPage'),
  'ResetPasswordPage',
);
const SettingsPage = lazyNamed(() => import('@/pages/SettingsPage/SettingsPage'), 'SettingsPage');

let revealedOnMount = false;

function RemoteMachineSync({ machineId }: { machineId: string }) {
  useRemoteMachineSync(machineId);
  return null;
}

function LaunchGateRoute() {
  const { pathname } = useLocation();
  const hasLeftLaunchChat = pathname !== '/' && pathname !== `/chat/${launchChatId}`;
  useLayoutEffect(() => {
    if (hasLeftLaunchChat) useLaunchGateStore.getState().release();
  }, [hasLeftLaunchChat]);
  return null;
}

function AppContent() {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const hasToken = !!authService.getToken();
  const isSessionAuthenticated = isAuthenticated && hasToken;
  const queryClient = useQueryClient();
  const [, setStartupRoutesLoaded] = useState(false);
  const {
    data: user,
    isLoading,
    isFetched,
  } = useCurrentUserQuery({
    enabled: hasToken,
    retry: false,
  });

  // Sync auth via effect (not render): Zustand is optimistic on first paint; correcting after
  // the user query must not set external store state during render (cascading updates).
  useEffect(() => {
    if (hasToken && user) {
      useAuthStore.getState().setAuthenticated(true);
    } else if (isAuthenticated && !hasToken) {
      useAuthStore.getState().setAuthenticated(false);
    }
  }, [user, hasToken, isAuthenticated]);

  useMountEffect(() => {
    if (!isSessionAuthenticated) return;
    // lazy() commits its fallback even for a loaded page, and React holds the retry's reveal for
    // 300 ms. An ordinary update renders the page at once.
    void preloadStartupRoutes().then(() => setStartupRoutesLoaded(true));
    if (launchChannelId) void prefetchChannelOpen(queryClient, launchChannelId);
    if (!launchChatId) return;
    return releaseLaunchGateAfter(prefetchChatOpen(queryClient, launchChatId));
  });

  const launchSettled = useLaunchSettled();
  useLocalStreamRestoration({ enabled: isSessionAuthenticated });
  useChatEvents({ enabled: isSessionAuthenticated });
  useMachineStatusPolling(isSessionAuthenticated);
  const onlineMachineIds = useOnlineRemoteMachineIds();
  useNotificationPermissionPrompt(isSessionAuthenticated && launchSettled);
  usePushNotifications(isSessionAuthenticated);

  // Initial load only: an errored query with no data goes back to pending when a child's
  // mount refetches it, which would unmount that child and loop while the backend is down.
  const showLoading = hasToken && isLoading && !isFetched;

  return (
    <Suspense fallback={<LoadingScreen />}>
      {isSessionAuthenticated &&
        onlineMachineIds.map((machineId) => (
          <RemoteMachineSync key={machineId} machineId={machineId} />
        ))}
      <Routes>
        <Route
          path="/login"
          element={
            <AuthRoute isAuthenticated={isSessionAuthenticated} requireAuth={false}>
              <LoginPage />
            </AuthRoute>
          }
        />
        <Route
          path="/signup"
          element={
            <AuthRoute isAuthenticated={isSessionAuthenticated} requireAuth={false}>
              <SignupPage />
            </AuthRoute>
          }
        />
        <Route path="/verify-email" element={<EmailVerificationPage />} />
        <Route
          path="/forgot-password"
          element={
            <AuthRoute isAuthenticated={isSessionAuthenticated} requireAuth={false}>
              <ForgotPasswordPage />
            </AuthRoute>
          }
        />
        <Route
          path="/reset-password"
          element={
            <AuthRoute isAuthenticated={isSessionAuthenticated} requireAuth={false}>
              <ResetPasswordPage />
            </AuthRoute>
          }
        />
        <Route
          path="/"
          element={
            <AuthRoute
              isAuthenticated={isSessionAuthenticated}
              requireAuth={true}
              showLoading={showLoading}
            >
              <HomePage />
            </AuthRoute>
          }
        />
        <Route
          path="/chat/:chatId"
          element={
            <AuthRoute
              isAuthenticated={isSessionAuthenticated}
              requireAuth={true}
              showLoading={showLoading}
            >
              <ChatPage />
            </AuthRoute>
          }
        />
        <Route
          path="/channels/:channelId"
          element={
            <AuthRoute
              isAuthenticated={isSessionAuthenticated}
              requireAuth={true}
              showLoading={showLoading}
            >
              <ChannelPage />
            </AuthRoute>
          }
        />
        <Route
          path="/inbox"
          element={
            <AuthRoute
              isAuthenticated={isSessionAuthenticated}
              requireAuth={true}
              showLoading={showLoading}
            >
              <InboxPage />
            </AuthRoute>
          }
        />
        <Route
          path="/settings"
          element={
            <AuthRoute
              isAuthenticated={isSessionAuthenticated}
              requireAuth={true}
              showLoading={showLoading}
            >
              <SettingsPage />
            </AuthRoute>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}

// Window starts hidden (visible:false); call once a first screen has committed.
function revealAppWindow() {
  getCurrentWindow()
    .show()
    .catch((error) => console.error('Failed to reveal app window:', error));
}

function preloadStartupRoutes() {
  const lastThreadKind = useUIStore.getState().lastThread?.kind;
  return Promise.allSettled([
    importHomePage(),
    lastThreadKind === 'chat' && importChatPage(),
    lastThreadKind === 'channel' && importChannelPage(),
  ]);
}

export default function App() {
  const resolvedTheme = useResolvedTheme();
  const palette = useAppliedPalette();
  const transcriptWidth = useUIStore((state) => state.transcriptWidth);
  const codeFontSize = useUIStore((state) => state.codeFontSize);
  // Web/mobile ready immediately; desktop waits for sidecar port.
  const [shellReady, setShellReady] = useState(!isTauri());
  const [desktopError, setDesktopError] = useState<string | null>(null);
  const [authHydrated, setAuthHydrated] = useState(false);
  const accountChanged = useSyncExternalStore(authStorage.subscribe, authStorage.hasAccountChanged);

  // Stores, queues and in-flight requests still belong to the previous account; only a new page
  // drops them all.
  useEffect(() => {
    if (!accountChanged) return;
    void authStorage.whenPersisted().then(() => window.location.replace('/'));
  }, [accountChanged]);

  useGlobalStream({ enabled: authHydrated && shellReady });

  useMountEffect(() => {
    let cancelled = false;

    if (isPairingHash(window.location.hash)) {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    }
    const stopFollowingMachines = followMachinesFromOtherTabs();

    authStorage
      .hydrate()
      .catch((error) => {
        console.error('Auth storage hydration failed:', error);
      })
      .finally(() => {
        if (cancelled) return;
        useAuthStore.getState().setAuthenticated(!!authStorage.getToken());
        if (isMobileApp()) apiClient.renewTokenAtLaunch();
        setAuthHydrated(true);
      });

    return () => {
      cancelled = true;
      stopFollowingMachines();
    };
  });

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    // data-palette selects CSS-var overrides; light/dark have no override block.
    document.documentElement.setAttribute('data-palette', palette);
    const metaThemeColor = document.querySelector('meta[name="theme-color"]');
    metaThemeColor?.setAttribute('content', PALETTE_TOKENS[palette].surface);
  }, [resolvedTheme, palette]);

  useEffect(() => {
    document.documentElement.setAttribute('data-transcript-width', transcriptWidth);
  }, [transcriptWidth]);

  useEffect(() => {
    document.documentElement.style.setProperty('--code-font-size', String(codeFontSize));
  }, [codeFontSize]);

  useMountEffect(() => {
    // Mobile: backend URL is build-time (.env.mobile); no sidecar port wait.
    if (isMobileApp()) {
      setShellReady(true);
      revealAppWindow();
      return;
    }

    if (!isDesktopApp()) return;

    // LoadingScreen has committed here. StrictMode re-runs this effect: show once per page load.
    if (!revealedOnMount) {
      revealedOnMount = true;
      revealAppWindow();
    }
    void preloadStartupRoutes();

    let cancelled = false;

    invoke<number>('get_backend_port')
      .then((port) => {
        if (cancelled) return;
        setApiPort(port);
        setShellReady(true);
      })
      .catch((error) => {
        if (cancelled) return;
        console.error('Failed to resolve desktop backend port:', error);
        setDesktopError('Desktop backend failed to start. Restart Agentrove and try again.');
      });

    return () => {
      cancelled = true;
    };
  });

  useMountEffect(() => {
    if (import.meta.env.DEV || !isDesktopApp()) return;

    const unlisten = attachDesktopUpdate();
    return () => {
      void unlisten.then((stop) => stop());
    };
  });

  useDesktopZoom();
  useAppBadge();

  // Tauri release builds disable Cmd/Ctrl+R reload by default.
  useMountEffect(() => {
    if (!isTauri()) return;

    function handler(e: KeyboardEvent) {
      const accel = e.metaKey || e.ctrlKey;
      if (!accel || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'r') return;
      e.preventDefault();
      window.location.reload();
    }

    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  });

  // Tauri doesn't open target="_blank" in the system browser by itself.
  useMountEffect(() => {
    if (!isTauri()) return;

    let openUrl: ((url: string) => Promise<void>) | null = null;
    void import('@tauri-apps/plugin-opener').then((m) => {
      openUrl = m.openUrl;
    });

    function handler(e: MouseEvent) {
      if (!openUrl || e.defaultPrevented || !(e.target instanceof Element)) return;
      const anchor = e.target.closest('a');
      if (!anchor) return;

      const href = anchor.getAttribute('href');
      if (!href || !(href.startsWith('http://') || href.startsWith('https://'))) return;

      e.preventDefault();
      void openUrl(href);
    }

    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  });

  if (desktopError) {
    return (
      <div className={styles['error-shell']}>
        <DesktopDragRegion />
        <div className={styles['error-body']}>
          <div className={styles['error-card']}>{desktopError}</div>
        </div>
      </div>
    );
  }

  if (!shellReady || !authHydrated || accountChanged) {
    return <LoadingScreen />;
  }

  return (
    <BrowserRouter>
      {/* #root isolates its stacking context; modals portal to body, so toasts must too. */}
      {createPortal(<Toaster {...toasterConfig} />, document.body)}
      <ErrorBoundary>
        <LaunchGateRoute />
        <AppContent />
      </ErrorBoundary>
    </BrowserRouter>
  );
}
