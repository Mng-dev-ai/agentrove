import { useIsMobile } from '@/hooks/useIsMobile';
import { isMobileApp } from '@/utils/platform';

// Closed panels, `@`, `/` and the command menu fetch on use, except in the iOS app at desktop width.
export const useLoadsPanelDataAtLaunch = (): boolean => !useIsMobile() && isMobileApp();
