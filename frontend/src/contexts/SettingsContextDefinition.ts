import { createContext } from 'react';
import type { UserSettings } from '@/types/user.types';

type PersistSettingsFn = (
  updater: (previous: UserSettings) => UserSettings,
  options?: { errorMessage?: string; versioned?: boolean },
) => Promise<void>;

export interface SettingsContextValue {
  localSettings: UserSettings;
  persistSettings: PersistSettingsFn;
}

export const SettingsContext = createContext<SettingsContextValue | null>(null);
