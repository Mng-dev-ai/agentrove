import type { StateCreator } from 'zustand';
import type {
  Theme,
  ThemeState,
  UIState,
  UIActions,
  TranscriptWidth,
  Palette,
} from '@/types/ui.types';
import { MOBILE_BREAKPOINT } from '@/config/constants';
import {
  EMPTY_SIDEBAR_FILTERS,
  type SidebarActivityKind,
  type SidebarFilters,
} from '@/store/sidebarFilters';
import type { UIStoreState } from '@/store/uiStore';
import { DARK_PALETTES, PALETTE_TOKENS, THEME_CYCLE, getThemeMeta } from '@/utils/theme';

export const SIDEBAR_SECTIONS = ['pinned', 'recents'] as const;
const PALETTE_KEYS: readonly string[] = Object.keys(PALETTE_TOKENS);
export const MIN_SIDEBAR_WIDTH = 220;
export const MAX_SIDEBAR_WIDTH = 560;
export const DEFAULT_SIDEBAR_WIDTH = 300;

export const clampSidebarWidth = (width: number): number =>
  Math.max(MIN_SIDEBAR_WIDTH, Math.min(MAX_SIDEBAR_WIDTH, Math.round(width)));

export type SidebarSection = (typeof SIDEBAR_SECTIONS)[number];

export type PreferencesSlice = ThemeState &
  Pick<UIState, 'sidebarOpen' | 'sidebarWidth'> &
  Pick<UIActions, 'setSidebarOpen' | 'setSidebarWidth'> & {
    // Persisted so reload keeps the narrowed sidebar view.
    sidebarFilters: SidebarFilters;
    setSidebarFilters: (filters: SidebarFilters) => void;
    sidebarActivityView: SidebarActivityKind | null;
    setSidebarActivityView: (view: SidebarActivityKind | null) => void;
    collapsedSidebarSections: SidebarSection[];
    toggleSidebarSection: (section: SidebarSection) => void;
    diffStyle: 'unified' | 'split';
    setDiffStyle: (style: 'unified' | 'split') => void;
    codeFontSize: number;
    setCodeFontSize: (size: number) => void;
    transcriptWidth: TranscriptWidth;
    setTranscriptWidth: (width: TranscriptWidth) => void;
  };

type ThemeSlots = Pick<ThemeState, 'lightTheme' | 'darkTheme'>;

export const getInitialSidebarState = (): boolean => {
  if (typeof window === 'undefined') return false;
  return window.innerWidth >= MOBILE_BREAKPOINT;
};

export function isPalette(value: string | undefined): value is Palette {
  return value !== undefined && PALETTE_KEYS.includes(value);
}

// An explicitly chosen concrete theme is the user's pick for its base.
function slotFor(theme: Theme): Partial<ThemeSlots> {
  if (theme === 'system') return {};
  return DARK_PALETTES.has(theme) ? { darkTheme: theme } : { lightTheme: theme };
}

export function selectAppliedTheme(state: ThemeState): Theme {
  return state.themePreview ?? state.theme;
}

export const createPreferencesSlice: StateCreator<
  UIStoreState,
  [['zustand/persist', unknown]],
  [],
  PreferencesSlice
> = (set, get) => ({
  theme: 'dark',
  toggleTheme: () =>
    set((state) => {
      const i = THEME_CYCLE.indexOf(state.theme);
      return { theme: THEME_CYCLE[(i + 1) % THEME_CYCLE.length] };
    }),
  setTheme: (theme) => set({ theme, ...slotFor(theme) }),
  // Leaving a mode remembers the active theme, however it was chosen.
  setThemeMode: (mode) =>
    set((state) => {
      const slots: ThemeSlots = {
        lightTheme: state.lightTheme,
        darkTheme: state.darkTheme,
        ...slotFor(getThemeMeta(state.theme).value),
      };
      const theme =
        mode === 'system' ? 'system' : mode === 'dark' ? slots.darkTheme : slots.lightTheme;
      return { ...slots, theme };
    }),
  themePreview: null,
  setThemePreview: (themePreview) => set({ themePreview }),
  lightTheme: 'light',
  setLightTheme: (lightTheme) => set({ lightTheme }),
  darkTheme: 'dark',
  setDarkTheme: (darkTheme) => set({ darkTheme }),
  sidebarOpen: getInitialSidebarState(),
  setSidebarOpen: (isOpen) => set({ sidebarOpen: isOpen }),
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  setSidebarWidth: (width) => {
    const next = clampSidebarWidth(width);
    if (next === get().sidebarWidth) return;
    set({ sidebarWidth: next });
  },
  sidebarFilters: EMPTY_SIDEBAR_FILTERS,
  setSidebarFilters: (filters) => set({ sidebarFilters: filters }),
  sidebarActivityView: null,
  setSidebarActivityView: (view) => set({ sidebarActivityView: view }),
  collapsedSidebarSections: [],
  toggleSidebarSection: (section) =>
    set((state) => ({
      collapsedSidebarSections: state.collapsedSidebarSections.includes(section)
        ? state.collapsedSidebarSections.filter((s) => s !== section)
        : [...state.collapsedSidebarSections, section],
    })),
  diffStyle: 'unified',
  setDiffStyle: (diffStyle) => set({ diffStyle }),
  codeFontSize: 13,
  setCodeFontSize: (codeFontSize) => set({ codeFontSize }),
  transcriptWidth: 'default',
  setTranscriptWidth: (transcriptWidth) => set({ transcriptWidth }),
});
