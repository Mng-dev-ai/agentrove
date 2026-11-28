import { PALETTE_TOKENS } from '@/utils/theme';
import type { Palette } from '@/types/ui.types';

// Sandboxed frames are separate documents that can't read the app's CSS vars, so they
// get hex values. Names follow the MCP Apps standard host style variables.
const SHARED_VARS: Record<string, string> = {
  '--font-sans': 'system-ui, -apple-system, sans-serif',
  '--font-serif': "Georgia, 'Times New Roman', serif",
  '--font-mono': "'SF Mono', Menlo, Consolas, monospace",
  '--border-radius-md': '8px',
  '--border-radius-lg': '12px',
  '--border-radius-xl': '16px',
};

const DARK_VARS: Record<string, string> = {
  '--color-text-info': '#60a5fa',
  '--color-text-success': '#4ade80',
  '--color-text-warning': '#fbbf24',
  '--color-text-danger': '#f87171',
  '--color-background-info': '#1e3a8a',
  '--color-background-success': '#14532d',
  '--color-background-warning': '#78350f',
  '--color-background-danger': '#7f1d1d',
  '--color-border-primary': 'rgba(255,255,255,0.4)',
  '--color-border-secondary': 'rgba(255,255,255,0.3)',
  '--color-border-tertiary': 'rgba(255,255,255,0.15)',
  '--color-border-info': '#3b82f6',
  ...SHARED_VARS,
};

const LIGHT_VARS: Record<string, string> = {
  '--color-text-info': '#2563eb',
  '--color-text-success': '#16a34a',
  '--color-text-warning': '#d97706',
  '--color-text-danger': '#dc2626',
  '--color-background-info': '#eff6ff',
  '--color-background-success': '#f0fdf4',
  '--color-background-warning': '#fffbeb',
  '--color-background-danger': '#fef2f2',
  '--color-border-primary': 'rgba(0,0,0,0.4)',
  '--color-border-secondary': 'rgba(0,0,0,0.3)',
  '--color-border-tertiary': 'rgba(0,0,0,0.15)',
  '--color-border-info': '#2563eb',
  ...SHARED_VARS,
};

export const FRAME_BASE_CSS = `
  button { background: transparent; border: 0.5px solid var(--color-border-secondary); border-radius: var(--border-radius-md); padding: 6px 14px; font-size: 13px; color: var(--color-text-primary); cursor: pointer; font-family: var(--font-sans); }
  button:hover { background: var(--color-background-secondary); }
  input[type="range"] { -webkit-appearance: none; height: 4px; background: var(--color-border-tertiary); border-radius: 2px; }
  input[type="range"]::-webkit-slider-thumb { -webkit-appearance: none; width: 18px; height: 18px; border-radius: 50%; background: var(--color-background-primary); border: 0.5px solid var(--color-border-secondary); cursor: pointer; }
  select { background: var(--color-background-primary); border: 0.5px solid var(--color-border-tertiary); border-radius: var(--border-radius-md); padding: 6px 10px; font-size: 13px; color: var(--color-text-primary); font-family: var(--font-sans); }
  input[type="text"], input[type="number"] { background: var(--color-background-primary); border: 0.5px solid var(--color-border-tertiary); border-radius: var(--border-radius-md); padding: 6px 10px; font-size: 13px; color: var(--color-text-primary); font-family: var(--font-sans); }
  * { box-sizing: border-box; margin: 0; font-family: var(--font-sans); }
  body { background: transparent; color: var(--color-text-primary); line-height: 1.5; padding: 1rem; }
`;

export const getFrameThemeVariables = (
  isDark: boolean,
  palette: Palette,
): Record<string, string> => {
  const t = PALETTE_TOKENS[palette];
  return {
    ...(isDark ? DARK_VARS : LIGHT_VARS),
    '--color-text-primary': t.textPrimary,
    '--color-text-secondary': t.textSecondary,
    '--color-text-tertiary': t.textTertiary,
    '--color-background-primary': t.surface,
    '--color-background-secondary': t.surfaceSecondary,
    '--color-background-tertiary': t.surfaceTertiary,
  };
};
