import { isDesktopApp } from '@/utils/platform';

export function startupMark(phase: string): void {
  if (!isDesktopApp()) return;
  console.info(`[startup] ${Math.round(performance.timeOrigin + performance.now())} ${phase}`);
}
