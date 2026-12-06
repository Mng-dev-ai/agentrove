import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { stageSource } from './stage_source.mjs';

const REPO_FILES = [
  'backend/alembic.ini',
  'backend/migrate.py',
  'backend/app/main.py',
  'backend/migrations/env.py',
  'desktop/entry.py',
  'mcp-server/server.py',
];

function writeFiles(rootDir, paths) {
  for (const path of paths) {
    mkdirSync(dirname(join(rootDir, path)), { recursive: true });
    writeFileSync(join(rootDir, path), path);
  }
}

function makeScratch(t) {
  const scratch = mkdtempSync(join(tmpdir(), 'stage-source-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  return scratch;
}

test('stages the sidecar sources without bytecode or virtualenvs', (t) => {
  const scratch = makeScratch(t);
  const rootDir = join(scratch, '.venv', '__pycache__', 'repo');
  const destDir = join(scratch, 'sidecar');
  writeFiles(rootDir, [
    ...REPO_FILES,
    'backend/app/__pycache__/main.cpython-312.pyc',
    'backend/app/services/__pycache__/notes.txt',
    'backend/app/loose.pyc',
    'backend/migrations/__pycache__/env.cpython-312.pyc',
    'mcp-server/.venv/lib/site.py',
    'mcp-server/tools/.venv/bin/python',
    'mcp-server/tools/helper.py',
  ]);

  stageSource(rootDir, destDir);

  assert.deepEqual(readdirSync(destDir, { recursive: true }).sort(), [
    'alembic.ini',
    'app',
    'app/main.py',
    'app/services',
    'entry.py',
    'mcp-server',
    'mcp-server/server.py',
    'mcp-server/tools',
    'mcp-server/tools/helper.py',
    'migrate.py',
    'migrations',
    'migrations/env.py',
  ]);
});

test('restaging replaces the staged sources and keeps sibling runtime files', (t) => {
  const scratch = makeScratch(t);
  const rootDir = join(scratch, 'repo');
  const destDir = join(scratch, 'sidecar');
  writeFiles(rootDir, [...REPO_FILES, 'backend/app/removed.py']);
  writeFiles(destDir, ['python/bin/python3']);

  stageSource(rootDir, destDir);
  rmSync(join(rootDir, 'backend/app/removed.py'));
  stageSource(rootDir, destDir);

  assert.equal(existsSync(join(destDir, 'app/main.py')), true);
  assert.equal(existsSync(join(destDir, 'app/removed.py')), false);
  assert.equal(existsSync(join(destDir, 'python/bin/python3')), true);
});
