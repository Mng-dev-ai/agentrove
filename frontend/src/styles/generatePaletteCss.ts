import type { PaletteDef } from './palettes';
import { BASE_PALETTES, PALETTES } from './palettes';

// Color fields of PaletteDef mapped to their CSS custom-property name (light-base form).
// Dark-base palettes insert `-dark` after the first segment: surface → surface-dark,
// surface-secondary → surface-dark-secondary, text-primary → text-dark-primary.
type ColorField = Exclude<keyof PaletteDef, 'base'>;

const VAR_NAMES: Record<ColorField, string> = {
  surface: 'surface',
  surfaceSecondary: 'surface-secondary',
  surfaceTertiary: 'surface-tertiary',
  surfaceHover: 'surface-hover',
  surfaceActive: 'surface-active',
  border: 'border',
  borderSecondary: 'border-secondary',
  borderHover: 'border-hover',
  textPrimary: 'text-primary',
  textSecondary: 'text-secondary',
  textTertiary: 'text-tertiary',
  textQuaternary: 'text-quaternary',
};

const COLOR_FIELDS = Object.keys(VAR_NAMES) as ColorField[];

// @pierre/diffs re-skins its code/gutter/buffer surfaces via `--diffs-*-override` vars
// (inherited through :root). Each maps to one --theme-* token, so plain light/dark and
// every palette share one rule. Syntax colors come from generateDiffSyntaxCss.ts;
// only these backgrounds are overridden so the diff matches the editor.
const DIFF_OVERRIDES: Record<string, string> = {
  'bg-context': 'surface-secondary',
  'bg-buffer': 'surface',
  'bg-context-gutter': 'surface',
  'bg-separator': 'surface-tertiary',
  'fg-number': 'text-quaternary',
  'bg-hover': 'surface-hover',
  'bg-selection': 'surface-active',
  'bg-selection-number': 'surface-active',
};

// Tailwind reads tokens as `rgb(var(--x) / alpha)`, so vars hold space-separated channels.
const hexToChannels = (hex: string): string => {
  const match = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!match) throw new Error(`Invalid palette hex: ${hex}`);
  const n = parseInt(match[1], 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
};

const toDarkVar = (name: string): string => {
  const i = name.indexOf('-');
  return i === -1 ? `${name}-dark` : `${name.slice(0, i)}-dark${name.slice(i)}`;
};

const paletteLines = (def: PaletteDef): string[] =>
  COLOR_FIELDS.map((field) => {
    const cssVar = def.base === 'dark' ? toDarkVar(VAR_NAMES[field]) : VAR_NAMES[field];
    return `  --${cssVar}: ${hexToChannels(def[field])};`;
  });

// Emit the base `:root` channels and the `:root[data-palette=...]` override blocks from
// the hex source of truth — the single producer of the RGB-channel CSS components consume.
export function generatePaletteCss(): string {
  const base = [...paletteLines(BASE_PALETTES.light), ...paletteLines(BASE_PALETTES.dark)];
  const blocks = (Object.keys(PALETTES) as (keyof typeof PALETTES)[]).map(
    (name) => `:root[data-palette='${name}'] {\n${paletteLines(PALETTES[name]).join('\n')}\n}`,
  );
  return `${[`:root {\n${base.join('\n')}\n}`, ...blocks].join('\n\n')}\n`;
}

export function generateDiffPaletteCss(): string {
  const lines = Object.entries(DIFF_OVERRIDES).map(
    ([diffVar, token]) => `  --diffs-${diffVar}-override: var(--theme-${token});`,
  );
  // The main code/gutter background has no -override hook — pierre derives it from the
  // Shiki theme's bg via --diffs-light-bg/--diffs-dark-bg, set on :host inside the shadow
  // root. Outer-context declarations on the host element beat shadow :host rules, so
  // re-point both slots at the app surface. Must target diffs-container, not :root —
  // :host sets the var on the host directly, which beats inheritance.
  const host = `diffs-container {\n  --diffs-light-bg: var(--theme-surface-secondary);\n  --diffs-dark-bg: var(--theme-surface-secondary);\n}`;
  return `:root {\n${lines.join('\n')}\n}\n${host}\n`;
}
