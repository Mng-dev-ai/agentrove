import { type ReactNode, useMemo } from 'react';
import { SettingsContext, type SettingsContextValue } from './SettingsContextDefinition';
import type { UserSettings } from '@/types/user.types';

interface SettingsProviderProps {
  localSettings: UserSettings;
  persistSettings: SettingsContextValue['persistSettings'];
  children: ReactNode;
}

export function SettingsProvider({
  localSettings,
  persistSettings,
  children,
}: SettingsProviderProps) {
  const value = useMemo<SettingsContextValue>(
    () => ({ localSettings, persistSettings }),
    [localSettings, persistSettings],
  );
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
}
