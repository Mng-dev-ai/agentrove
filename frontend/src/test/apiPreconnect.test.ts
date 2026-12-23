import { build, type Rollup } from 'vite';
import { afterEach, expect, it, vi } from 'vitest';

async function buildIndexHtml(platform: string, apiUrl: string): Promise<string> {
  vi.stubEnv('VITE_PLATFORM', platform);
  vi.stubEnv('VITE_API_BASE_URL', apiUrl);
  const { output } = (await build({
    mode: 'mobile',
    logLevel: 'silent',
    plugins: [
      {
        name: 'empty-entry',
        enforce: 'pre',
        load: (id) => (id.endsWith('/src/main.tsx') ? '' : null),
      },
    ],
    build: { write: false, rollupOptions: { output: { manualChunks: () => undefined } } },
  })) as Rollup.RollupOutput;
  const html = output.find((file) => file.fileName === 'index.html');
  return html?.type === 'asset' ? String(html.source) : '';
}

afterEach(() => vi.unstubAllEnvs());

it.each([
  ['mobile', 'https://api.example.invalid:8443/api/v1', ['https://api.example.invalid:8443']],
  ['web', 'https://api.example.invalid:8443/api/v1', []],
  ['mobile', '/api/v1', []],
  ['mobile', 'https://', []],
])('preconnects a %s build with API %s to %j', async (platform, apiUrl, origins) => {
  const html = await buildIndexHtml(platform, apiUrl);

  expect(html).toContain('<div id="root">');
  expect(html.match(/<link[^>]*rel="preconnect"[^>]*>/g) ?? []).toEqual(
    origins.map((origin) => `<link rel="preconnect" href="${origin}" crossorigin>`),
  );
});
