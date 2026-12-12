import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const LAZY_CHUNK_PREFIXES = ['monaco-', 'mermaid-', 'terminal-', 'markdown-'];

const distDir = process.argv[2];
if (!distDir) {
  console.error('Usage: node scripts/check-startup-assets.mjs <distDir>');
  process.exit(2);
}

const html = readFileSync(path.join(distDir, 'index.html'), 'utf8');
const names = [...new Set(html.match(/\/assets\/[^"'\s]+\.(?:js|css)/g) ?? [])].map((ref) =>
  ref.slice('/assets/'.length),
);

let rawTotal = 0;
let gzipTotal = 0;
console.log(`Startup assets in ${distDir}/index.html:`);
for (const name of names) {
  const bytes = readFileSync(path.join(distDir, 'assets', name));
  const gzip = gzipSync(bytes, { level: 6 }).length;
  rawTotal += bytes.length;
  gzipTotal += gzip;
  console.log(`  ${name}  raw ${bytes.length}  gzip ${gzip}`);
}
console.log(`  total  raw ${rawTotal}  gzip ${gzipTotal}`);

const lazy = names.filter((name) => LAZY_CHUNK_PREFIXES.some((prefix) => name.startsWith(prefix)));
if (lazy.length > 0) {
  console.error(
    `${distDir}/index.html loads lazy chunks at startup: ${lazy.join(', ')}. ` +
      'Only the entry and its eager vendor chunks may be referenced; see manualChunks in vite.config.ts.',
  );
  process.exit(1);
}
