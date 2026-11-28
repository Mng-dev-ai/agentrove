import { describe, it, expect } from 'vitest';
import { BASE_PALETTES } from './palettes';
import type { PaletteDef } from './palettes';
import { generatePaletteCss } from './generatePaletteCss';
import { THEME_DATA } from './editorThemes';
import { PALETTE_TOKENS } from '@/utils/theme';
import { getFrameThemeVariables } from '@/utils/frameTheme';
import { buildTerminalTheme } from '@/utils/terminal';

const VARS: [Exclude<keyof PaletteDef, 'base'>, string, string][] = [
  ['surface', 'surface', 'surface-dark'],
  ['surfaceSecondary', 'surface-secondary', 'surface-dark-secondary'],
  ['surfaceTertiary', 'surface-tertiary', 'surface-dark-tertiary'],
  ['surfaceHover', 'surface-hover', 'surface-dark-hover'],
  ['surfaceActive', 'surface-active', 'surface-dark-active'],
  ['border', 'border', 'border-dark'],
  ['borderSecondary', 'border-secondary', 'border-dark-secondary'],
  ['borderHover', 'border-hover', 'border-dark-hover'],
  ['textPrimary', 'text-primary', 'text-dark-primary'],
  ['textSecondary', 'text-secondary', 'text-dark-secondary'],
  ['textTertiary', 'text-tertiary', 'text-dark-tertiary'],
  ['textQuaternary', 'text-quaternary', 'text-dark-quaternary'],
];

const channels = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');

const rootBlock = () => /^:root \{\n([^}]*)\}/m.exec(generatePaletteCss())?.[1] ?? '';

describe.each(['light', 'dark'] as const)('base %s palette', (base) => {
  const def = BASE_PALETTES[base];

  it('emits every channel var in the plain :root block', () => {
    const block = rootBlock();
    for (const [field, lightVar, darkVar] of VARS) {
      const cssVar = base === 'dark' ? darkVar : lightVar;
      expect(block).toContain(`  --${cssVar}: ${channels(def[field])};\n`);
    }
  });

  it('feeds PALETTE_TOKENS, frames, the terminal and the editor', () => {
    expect(PALETTE_TOKENS[base]).toEqual({
      surface: def.surface,
      surfaceSecondary: def.surfaceSecondary,
      surfaceTertiary: def.surfaceTertiary,
      surfaceActive: def.surfaceActive,
      borderHover: def.borderHover,
      textPrimary: def.textPrimary,
      textSecondary: def.textSecondary,
      textTertiary: def.textTertiary,
    });
    expect(getFrameThemeVariables(base === 'dark', base)).toMatchObject({
      '--color-text-primary': def.textPrimary,
      '--color-text-secondary': def.textSecondary,
      '--color-text-tertiary': def.textTertiary,
      '--color-background-primary': def.surface,
      '--color-background-secondary': def.surfaceSecondary,
      '--color-background-tertiary': def.surfaceTertiary,
    });
    const terminal = buildTerminalTheme(base);
    expect(terminal?.background).toBe(def.surfaceSecondary);
    expect(terminal?.foreground).toBe(base === 'dark' ? '#e4e4e7' : '#27272a');
    expect(THEME_DATA[base].data.colors['editor.background']).toBe(def.surfaceSecondary);
  });
});

it('keeps the base hex values', () => {
  const block = rootBlock();
  expect(block).toContain('--surface: 245 245 245;');
  expect(block).toContain('--surface-dark: 17 17 17;');
  expect(block).toContain('--text-primary: 15 23 42;');
  expect(getFrameThemeVariables(true, 'dark')['--color-background-primary']).toBe('#111111');
});
