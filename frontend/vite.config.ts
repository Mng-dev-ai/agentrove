import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { execFileSync } from 'child_process';
import path from 'path';
import { generatePaletteCss, generateDiffPaletteCss } from './src/styles/generatePaletteCss';
import { BASE_PALETTES, PALETTES } from './src/styles/palettes';
import { generateDiffSyntaxCss } from './src/styles/generateDiffSyntaxCss';

// CSS generated from the hex palette source (src/styles/palettes.ts) at build time, so
// the RGB-channel vars aren't a second hand-maintained copy. Consumers import the virtual
// ids as a side-effect: main.tsx (surface tokens and syntax colours, global), DiffView (pierre diff tokens).
const VIRTUAL_CSS: Record<string, () => string> = {
  'virtual:palette-overrides.css': generatePaletteCss,
  'virtual:diff-palette-overrides.css': generateDiffPaletteCss,
  'virtual:diff-syntax.css': generateDiffSyntaxCss,
};

// Same rule as DARK_PALETTES in src/utils/theme.ts, for index.html's pre-paint script.
const DARK_THEMES = [
  'dark',
  ...Object.entries(PALETTES)
    .filter(([, palette]) => palette.base === 'dark')
    .map(([key]) => key),
];

function paletteCssPlugin(): Plugin {
  return {
    name: 'agentrove:palette-css',
    resolveId: (id) => (id in VIRTUAL_CSS ? `\0${id}` : null),
    load: (id) => (id.startsWith('\0') ? (VIRTUAL_CSS[id.slice(1)]?.() ?? null) : null),
    transformIndexHtml: (html) =>
      html
        .replace('__DARK_THEMES__', JSON.stringify(DARK_THEMES))
        .replaceAll('__DARK_SURFACE__', BASE_PALETTES.dark.surface)
        .replaceAll('__LIGHT_SURFACE__', BASE_PALETTES.light.surface),
  };
}

function apiPreconnectPlugin(): Plugin {
  let env: Record<string, unknown> = {};
  return {
    name: 'agentrove:api-preconnect',
    apply: 'build',
    configResolved: (config) => {
      env = config.env;
    },
    transformIndexHtml: () => {
      const apiUrl = env.VITE_API_BASE_URL;
      if (env.VITE_PLATFORM !== 'mobile') return;
      if (typeof apiUrl !== 'string' || !/^https?:\/\//i.test(apiUrl)) return;
      if (!URL.canParse(apiUrl)) return;
      return [
        {
          tag: 'link',
          attrs: { rel: 'preconnect', href: new URL(apiUrl).origin, crossorigin: true },
          injectTo: 'head-prepend',
        },
      ];
    },
  };
}

function git(...args: string[]): string {
  try {
    return execFileSync('git', args, {
      cwd: __dirname,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

const buildCommit =
  process.env.VITE_BUILD_COMMIT || git('rev-parse', '--short', 'HEAD') || 'unknown';
// scripts/ios-install.sh can rewrite the entitlements under src-tauri on every run, and Vite
// writes a vite.config.ts.timestamp-*.mjs beside this file while loading it.
const buildDirty =
  git('status', '--porcelain', '--', '.', ':!src-tauri', ':!vite.config.ts.timestamp-*') !== '';
const buildDate =
  process.env.VITE_BUILD_DATE || `${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export default defineConfig({
  define: {
    __BUILD_COMMIT__: JSON.stringify(buildCommit),
    __BUILD_DIRTY__: JSON.stringify(buildDirty),
    __BUILD_DATE__: JSON.stringify(buildDate),
  },
  plugins: [react(), paletteCssPlugin(), apiPreconnectPlugin()],
  css: {
    preprocessorOptions: {
      scss: {
        // sass-embedded via the modern API — the legacy JS API is deprecated
        api: 'modern-compiler',
      },
    },
  },
  worker: {
    // @pierre/diffs ships an imported worker entry, so desktop builds need
    // module workers instead of Vite's default IIFE output.
    format: 'es',
  },
  optimizeDeps: {
    include: ['mermaid', '@tanstack/react-query'],
    esbuildOptions: {
      target: 'esnext',
    },
  },
  build: {
    target: 'esnext',
    commonjsOptions: {
      include: [/mermaid/, /antd/, /@tanstack/, /node_modules/],
      transformMixedEsModules: true,
    },
    rollupOptions: {
      output: {
        manualChunks: {
          // Otherwise Rollup puts these helpers in a manual chunk it picks, and the entry preloads that chunk and its CSS.
          'vite-helpers': ['\0vite/preload-helper.js', '\0commonjsHelpers.js'],
          'react-vendor': ['react', 'react-dom', 'react-router-dom'],
          'query-vendor': ['@tanstack/react-query'],
          monaco: ['monaco-editor', '@monaco-editor/react'],
          terminal: ['@xterm/xterm', '@xterm/addon-fit', '@xterm/addon-clipboard'],
          mermaid: ['mermaid'],
          markdown: ['react-markdown', 'remark-gfm', 'remark-math', 'rehype-katex'],
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: true,
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://api:8080',
        changeOrigin: true,
        ws: true,
        secure: false,
      },
      '/admin': {
        target: 'http://api:8080',
        changeOrigin: false,
        secure: false,
        autoRewrite: true,
      },
    },
  },
});
