import { useEffect } from 'react';
import { addPluginListener, invoke, isTauri } from '@tauri-apps/api/core';
import { matchPath, useNavigate } from 'react-router-dom';
import { useSettingsQuery } from '@/hooks/queries/useSettingsQueries';
import { useLaunchSettled } from '@/store/launchGateStore';
import { useUIStore } from '@/store/uiStore';
import { isMobileApp } from '@/utils/platform';
import { registerPushDevice } from '@/utils/push';
import { logger } from '@/utils/logger';

// token is null when the user declined notifications.
type PushRegistration = { token: string; sandbox: boolean } | { token: null };

// iOS shell only: register this phone for APNs and open the chat a tapped push points at.
export function usePushNotifications(enabled: boolean): void {
  const navigate = useNavigate();
  const active = enabled && isMobileApp() && isTauri();
  const registers = useLaunchSettled() && active;
  const { data } = useSettingsQuery({ enabled: registers });
  const notificationsOn = data?.notifications_enabled;

  useEffect(() => {
    if (!registers || !notificationsOn) return;
    // The OS permission prompt can outlive a logout; don't register after it.
    let cancelled = false;
    invoke<PushRegistration>('plugin:push|register')
      .then((registration) => {
        if (cancelled || registration.token === null) return;
        return registerPushDevice(registration.token, registration.sandbox);
      })
      .catch((error) => logger.warn('Push registration failed', 'push', error));
    return () => {
      cancelled = true;
    };
  }, [registers, notificationsOn]);

  useEffect(() => {
    if (!active) return;
    // The native side keeps the tapped path until taken. Plugin events sent while
    // the webview was suspended or not yet listening can be lost, so also check on
    // mount and whenever the app comes back to the foreground.
    const openTappedPath = () => {
      invoke<{ path: string | null }>('plugin:push|take_launch_path')
        .then(({ path }) => {
          if (!path) return;
          const threadId = (matchPath('/chat/:id', path) ?? matchPath('/channels/:id', path))
            ?.params.id;
          if (threadId) {
            const ui = useUIStore.getState();
            ui.setSidebarOpen(false);
            ui.showConversation(threadId);
          }
          navigate(path);
        })
        .catch((error) => logger.warn('Push tap routing failed', 'push', error));
    };
    const openWhenVisible = () => {
      if (document.visibilityState === 'visible') openTappedPath();
    };
    openTappedPath();
    document.addEventListener('visibilitychange', openWhenVisible);
    const listener = addPluginListener('push', 'tap', openTappedPath);
    return () => {
      document.removeEventListener('visibilitychange', openWhenVisible);
      void listener.then((handle) => handle.unregister());
    };
  }, [active, navigate]);
}
