import { copyFileSync, cpSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXCLUDED_DIRS = ['__pycache__', '.venv'];

function copyTree(src, dest) {
  cpSync(src, dest, {
    recursive: true,
    filter: (path) =>
      !path.endsWith('.pyc') && !relative(src, path).split(sep).some((segment) => EXCLUDED_DIRS.includes(segment)),
  });
}

export function stageSource(rootDir, destDir) {
  for (const name of ['app', 'migrations', 'mcp-server']) {
    rmSync(join(destDir, name), { recursive: true, force: true });
  }
  mkdirSync(destDir, { recursive: true });
  const backendDir = join(rootDir, 'backend');
  copyTree(join(backendDir, 'app'), join(destDir, 'app'));
  copyTree(join(backendDir, 'migrations'), join(destDir, 'migrations'));
  // agent.py finds the MCP server at sidecar/mcp-server/server.py relative to sidecar/app.
  copyTree(join(rootDir, 'mcp-server'), join(destDir, 'mcp-server'));
  copyFileSync(join(backendDir, 'alembic.ini'), join(destDir, 'alembic.ini'));
  copyFileSync(join(backendDir, 'migrate.py'), join(destDir, 'migrate.py'));
  copyFileSync(join(rootDir, 'desktop', 'entry.py'), join(destDir, 'entry.py'));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) {
    throw new Error('Usage: node desktop/stage_source.mjs <dest>');
  }
  stageSource(resolve(dirname(fileURLToPath(import.meta.url)), '..'), resolve(process.argv[2]));
}
