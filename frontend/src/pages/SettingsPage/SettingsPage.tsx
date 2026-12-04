import { useState, useCallback, useEffect, useRef, Suspense } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import type { NotifySetting, UserSettings, UserSettingsUpdate } from '@/types/user.types';
import type { ApiFieldKey } from '@/types/settings.types';
import { useDeleteAllChatsMutation } from '@/hooks/queries/useChatQueries';
import { useSettingsQuery, useUpdateSettingsMutation } from '@/hooks/queries/useSettingsQueries';
import { listLoadState } from '@/hooks/queries/listLoad';
import { AlertCircle } from 'lucide-react';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { LoadErrorState } from '@/components/ui/shared/LoadErrorState/LoadErrorState';
import { Spinner } from '@/components/ui/primitives/Spinner/Spinner';
import { ErrorBoundary } from '@/components/ui/ErrorBoundary/ErrorBoundary';
import toast from 'react-hot-toast';
import { GeneralSettingsTab } from '@/components/settings/tabs/GeneralSettingsTab/GeneralSettingsTab';
import { AppearanceSettingsTab } from '@/components/settings/tabs/AppearanceSettingsTab/AppearanceSettingsTab';
import { NotificationsSettingsTab } from '@/components/settings/tabs/NotificationsSettingsTab/NotificationsSettingsTab';
import { SettingsProvider } from '@/contexts/SettingsContext';
import { useCurrentUserQuery } from '@/hooks/queries/useAuthQueries';
import { useAuthStore } from '@/store/authStore';
import { useLogout } from '@/hooks/useLogout';
import { useIsMobile } from '@/hooks/useIsMobile';
import { LOCAL_MACHINE_ID } from '@/types/machine.types';
import { getGeneralSecretFields } from '@/utils/settings';
import { lazyNamed } from '@/utils/lazyNamed';
import { SettingsSidebarNav } from './SettingsSidebarNav';
import { SettingsMobileNav } from './SettingsMobileNav';
import { SettingsMobileHome } from './SettingsMobileHome';
import { TAB_LABELS, type TabKey } from './settingsNavItems';
import styles from './SettingsPage.module.scss';
const PersonasSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/PersonasSettingsTab/PersonasSettingsTab'),
  'PersonasSettingsTab',
);
const ProvidersSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/ProvidersSettingsTab/ProvidersSettingsTab'),
  'ProvidersSettingsTab',
);
const MemorySettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/MemorySettingsTab/MemorySettingsTab'),
  'MemorySettingsTab',
);
const StreamActionsSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/StreamActionsSettingsTab/StreamActionsSettingsTab'),
  'StreamActionsSettingsTab',
);
const AutomationsSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/AutomationsSettingsTab/AutomationsSettingsTab'),
  'AutomationsSettingsTab',
);
const EnvVarsSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/EnvVarsSettingsTab/EnvVarsSettingsTab'),
  'EnvVarsSettingsTab',
);
const InstructionsSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/InstructionsSettingsTab/InstructionsSettingsTab'),
  'InstructionsSettingsTab',
);

const MachinesSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/MachinesSettingsTab/MachinesSettingsTab'),
  'MachinesSettingsTab',
);
const DevicesSettingsTab = lazyNamed(
  () => import('@/components/settings/tabs/DevicesSettingsTab/DevicesSettingsTab'),
  'DevicesSettingsTab',
);

const getErrorMessage = (error: unknown): string | undefined =>
  error instanceof Error ? error.message : undefined;

const tabLoadingFallback = (
  <div className={styles['tab-loading']}>
    <Spinner size="md" className={styles.spinner} />
  </div>
);

export function SettingsPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const { data: currentUser } = useCurrentUserQuery({ enabled: isAuthenticated });
  const userDisplayName = currentUser?.username || currentUser?.email || '';
  const logoutMutation = useLogout();
  // Deep-link tab from location.state (e.g. the machine picker's Add machine).
  const [selectedTab, setSelectedTab] = useState<TabKey | null>(() => {
    const requested = (location.state as { tab?: TabKey } | null)?.tab;
    return requested && requested in TAB_LABELS ? requested : null;
  });
  const isMobile = useIsMobile();
  const activeTab = selectedTab ?? 'general';
  const showMobileHome = isMobile && selectedTab === null;
  const [isDeleteAllDialogOpen, setIsDeleteAllDialogOpen] = useState(false);

  const generalSecretFields = getGeneralSecretFields();

  const settingsQuery = useSettingsQuery();
  const { data: settings, error: fetchError } = settingsQuery;
  const settingsLoad = listLoadState([settingsQuery]);
  const deleteAllChats = useDeleteAllChatsMutation();

  const [localSettings, setLocalSettings] = useState<UserSettings | null>(settings ?? null);
  const localSettingsRef = useRef<UserSettings | null>(localSettings);
  localSettingsRef.current = localSettings;

  const instantUpdateMutation = useUpdateSettingsMutation();

  const buildChangedPayload = useCallback(
    (current: UserSettings, previous: UserSettings): UserSettingsUpdate => {
      const payload: UserSettingsUpdate = {};
      const fields: (keyof UserSettings & keyof UserSettingsUpdate)[] = [
        'github_personal_access_token',
        'custom_instructions',
        'custom_env_vars',
        'personas',
        'stream_actions',
        'notifications_enabled',
        'notify_permission_requests',
        'notify_questions',
        'notify_completions',
        'notify_inbox_messages',
        'notify_sub_threads',
        'auto_steer_queued_messages',
        'auto_archive_idle_days',
        'title_model_id',
      ];

      for (const field of fields) {
        if (JSON.stringify(current[field]) !== JSON.stringify(previous[field])) {
          // Union-key index → value type collapses to undefined; cast past it.
          payload[field] = (current[field] ?? null) as never;
        }
      }
      return payload;
    },
    [],
  );

  const persistSettings = useCallback(
    async (
      updater: (previous: UserSettings) => UserSettings,
      options: { errorMessage?: string; versioned?: boolean } = {},
    ) => {
      if (!localSettingsRef.current) {
        throw new Error('Settings data is required before persisting changes');
      }

      const previousSettings = localSettingsRef.current;
      const updatedSettings = updater(previousSettings);

      setLocalSettings(updatedSettings);
      localSettingsRef.current = updatedSettings;

      try {
        const payload = buildChangedPayload(updatedSettings, previousSettings);
        if (Object.keys(payload).length === 0) return;

        const result = await instantUpdateMutation.mutateAsync(
          options.versioned
            ? {
                machineId: LOCAL_MACHINE_ID,
                read: previousSettings,
                update: (settings) => buildChangedPayload(updater(settings), settings),
              }
            : { machineId: LOCAL_MACHINE_ID, data: payload },
        );
        setLocalSettings(result);
        localSettingsRef.current = result;
        // Stable id collapses rapid successive autosaves into one updating toast
        toast.success('Saved', { id: 'settings-saved' });
      } catch (error) {
        setLocalSettings(previousSettings);
        localSettingsRef.current = previousSettings;
        toast.error(options.errorMessage || getErrorMessage(error) || 'Failed to update settings');
        throw error;
      }
    },
    [instantUpdateMutation, buildChangedPayload],
  );

  const [revealedFields, setRevealedFields] = useState<Record<ApiFieldKey, boolean>>({
    github_personal_access_token: false,
  });

  // persistSettings already surfaces failures via toast, so swallow the rejection here.
  const handlePersistSecret = (field: ApiFieldKey, value: string) => {
    void persistSettings((prev) => ({ ...prev, [field]: value || null })).catch(() => undefined);
  };

  const handlePersistInstructions = (value: string) => {
    void persistSettings((prev) => ({ ...prev, custom_instructions: value || null })).catch(
      () => undefined,
    );
  };

  const toggleFieldVisibility = (field: ApiFieldKey) => {
    setRevealedFields((prev) => ({ ...prev, [field]: !prev[field] }));
  };

  const handleDeleteAllChats = () => {
    setIsDeleteAllDialogOpen(true);
  };

  const handleNotificationsEnabledChange = (enabled: boolean) => {
    void persistSettings((prev) => ({ ...prev, notifications_enabled: enabled })).catch(
      () => undefined,
    );
  };

  const handleNotifySettingChange = (setting: NotifySetting, enabled: boolean) => {
    void persistSettings((prev) => ({ ...prev, [setting]: enabled })).catch(() => undefined);
  };

  const handleAutoSteerQueuedMessagesChange = (enabled: boolean) => {
    void persistSettings((prev) => ({ ...prev, auto_steer_queued_messages: enabled })).catch(
      () => undefined,
    );
  };

  const handleAutoArchiveIdleDaysChange = (days: number | null) => {
    void persistSettings((prev) => ({ ...prev, auto_archive_idle_days: days })).catch(
      () => undefined,
    );
  };

  const handleTitleModelChange = (modelId: string) => {
    void persistSettings((prev) => ({ ...prev, title_model_id: modelId })).catch(() => undefined);
  };

  const confirmDeleteAllChats = async () => {
    try {
      await deleteAllChats.mutateAsync();
      toast.success('All chats deleted successfully');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to delete all chats');
    } finally {
      setIsDeleteAllDialogOpen(false);
    }
  };

  useEffect(() => {
    if (settings) {
      setLocalSettings({ ...settings });
    }
  }, [settings]);

  const errorMessage = getErrorMessage(fetchError) ?? null;

  return (
    <div className={styles.settings}>
      <SettingsSidebarNav
        activeTab={activeTab}
        onTabChange={setSelectedTab}
        onBack={() => navigate('/')}
        userDisplayName={userDisplayName}
        onOpenSettings={() => navigate('/settings')}
        onSignOut={() => logoutMutation.mutate()}
      />

      <div className={styles.main}>
        {showMobileHome ? (
          <SettingsMobileNav title="Settings" onBack={() => navigate('/')} />
        ) : (
          <SettingsMobileNav
            title={TAB_LABELS[activeTab]}
            backLabel="Settings"
            onBack={() => setSelectedTab(null)}
          />
        )}

        <div className={styles.content}>
          <div className={styles['content-inner']}>
            {showMobileHome ? (
              <SettingsMobileHome onSelect={setSelectedTab} />
            ) : settingsLoad.loadFailed ? (
              <LoadErrorState
                icon={AlertCircle}
                message="Couldn't load settings"
                load={settingsLoad}
              />
            ) : !settings || !localSettings ? (
              // First load, or the frame before the sync effect copies settings → localSettings.
              tabLoadingFallback
            ) : (
              <>
                {errorMessage && (
                  <div className={styles['error-box']}>
                    <p className={styles['error-box-text']}>{errorMessage}</p>
                  </div>
                )}

                <SettingsProvider localSettings={localSettings} persistSettings={persistSettings}>
                  <ErrorBoundary>
                    <div className={styles.panels}>
                      {activeTab === 'general' && (
                        <div role="tabpanel" id="general-panel" aria-labelledby="general-tab">
                          <GeneralSettingsTab
                            fields={generalSecretFields}
                            settings={localSettings}
                            revealedFields={revealedFields}
                            onPersistSecret={handlePersistSecret}
                            onToggleVisibility={toggleFieldVisibility}
                            onDeleteAllChats={handleDeleteAllChats}
                            onAutoSteerQueuedMessagesChange={handleAutoSteerQueuedMessagesChange}
                            onTitleModelChange={handleTitleModelChange}
                            onAutoArchiveIdleDaysChange={handleAutoArchiveIdleDaysChange}
                          />
                        </div>
                      )}

                      {activeTab === 'appearance' && (
                        <div role="tabpanel" id="appearance-panel" aria-labelledby="appearance-tab">
                          <AppearanceSettingsTab />
                        </div>
                      )}

                      {activeTab === 'notifications' && (
                        <div
                          role="tabpanel"
                          id="notifications-panel"
                          aria-labelledby="notifications-tab"
                        >
                          <NotificationsSettingsTab
                            settings={localSettings}
                            onNotificationsEnabledChange={handleNotificationsEnabledChange}
                            onNotifySettingChange={handleNotifySettingChange}
                          />
                        </div>
                      )}

                      {activeTab === 'personas' && (
                        <div role="tabpanel" id="personas-panel" aria-labelledby="personas-tab">
                          <Suspense fallback={tabLoadingFallback}>
                            <PersonasSettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'providers' && (
                        <div role="tabpanel" id="providers-panel" aria-labelledby="providers-tab">
                          <Suspense fallback={tabLoadingFallback}>
                            <ProvidersSettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'memory' && (
                        <div role="tabpanel" id="memory-panel" aria-labelledby="memory-tab">
                          <Suspense fallback={tabLoadingFallback}>
                            <MemorySettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'stream_actions' && (
                        <div
                          role="tabpanel"
                          id="stream_actions-panel"
                          aria-labelledby="stream_actions-tab"
                        >
                          <Suspense fallback={tabLoadingFallback}>
                            <StreamActionsSettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'automations' && (
                        <div
                          role="tabpanel"
                          id="automations-panel"
                          aria-labelledby="automations-tab"
                        >
                          <Suspense fallback={tabLoadingFallback}>
                            <AutomationsSettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'env_vars' && (
                        <div role="tabpanel" id="env_vars-panel" aria-labelledby="env_vars-tab">
                          <Suspense fallback={tabLoadingFallback}>
                            <EnvVarsSettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'instructions' && (
                        <div
                          role="tabpanel"
                          id="instructions-panel"
                          aria-labelledby="instructions-tab"
                        >
                          <Suspense fallback={tabLoadingFallback}>
                            <InstructionsSettingsTab
                              instructions={localSettings.custom_instructions || ''}
                              onPersist={handlePersistInstructions}
                            />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'machines' && (
                        <div role="tabpanel" id="machines-panel" aria-labelledby="machines-tab">
                          <Suspense fallback={tabLoadingFallback}>
                            <MachinesSettingsTab />
                          </Suspense>
                        </div>
                      )}

                      {activeTab === 'devices' && (
                        <div role="tabpanel" id="devices-panel" aria-labelledby="devices-tab">
                          <Suspense fallback={tabLoadingFallback}>
                            <DevicesSettingsTab />
                          </Suspense>
                        </div>
                      )}
                    </div>
                  </ErrorBoundary>
                </SettingsProvider>
              </>
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        destructive
        isOpen={isDeleteAllDialogOpen}
        onClose={() => setIsDeleteAllDialogOpen(false)}
        onConfirm={confirmDeleteAllChats}
        title="Delete All Chats"
        message="Are you sure you want to delete all chats? This action cannot be undone."
        confirmLabel="Delete All"
        cancelLabel="Cancel"
      />
    </div>
  );
}
