import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  API_ORIGIN,
  BACKEND_DIR,
  BACKEND_ENV,
  CHANNEL_NAME,
  CHAT_TITLE,
  LONG_CHAT_TITLE,
  SMOKE_DIR,
} from './playwright.config';

const REPO_DIR = path.join(SMOKE_DIR, 'repo');
const LONG_CHAT_MESSAGES = 80;
// No API writes finished messages without running an agent, so they go straight into the DB.
const INSERT_MESSAGES = `
import json, sqlite3, sys, uuid
from datetime import datetime, timedelta, timezone
from app.core.config import get_settings

chat_id, model_id, count = uuid.UUID(sys.argv[1]).hex, sys.argv[2], int(sys.argv[3])
start = datetime(2026, 1, 1, tzinfo=timezone.utc)
rows = []
for i in range(count):
    user = i % 2 == 0
    text = f"Message {i}: " + " ".join(["line of seeded text"] * (3 if user else 12))
    event = {"type": "user_text" if user else "assistant_text", "text": text}
    when = (start + timedelta(minutes=i)).strftime("%Y-%m-%d %H:%M:%S.%f")
    rows.append((uuid.uuid4().hex, chat_id, text, json.dumps({"events": [event]}),
                 "user" if user else "assistant", None if user else model_id,
                 None if user else "opencode", when, when))
db = sqlite3.connect(get_settings().DATABASE_URL.split(":///", 1)[1])
db.executemany(
    "INSERT INTO messages (id, chat_id, content_text, content_render, role, model_id,"
    " agent_kind, stream_status, created_at, updated_at, last_seq, total_cost_usd)"
    " VALUES (?, ?, ?, ?, ?, ?, ?, 'completed', ?, ?, 0, 0)",
    rows,
)
db.commit()
`;

function git(...args: string[]): void {
  execFileSync('git', args, { cwd: REPO_DIR });
}

function createFixtureRepo(): void {
  mkdirSync(REPO_DIR, { recursive: true });
  git('init', '-q');
  writeFileSync(path.join(REPO_DIR, 'hello.ts'), 'export const greeting = "hello";\n');
  git('add', 'hello.ts');
  git('-c', 'user.name=smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-qm', 'init');
  writeFileSync(path.join(REPO_DIR, 'hello.ts'), 'export const greeting = "hello, smoke";\n');
}

async function api<T>(endpoint: string, init: RequestInit): Promise<T> {
  const response = await fetch(`${API_ORIGIN}/api/v1${endpoint}`, init);
  if (!response.ok) {
    throw new Error(`${endpoint}: ${response.status} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

export default async function seed(): Promise<() => void> {
  createFixtureRepo();
  const { access_token } = await api<{ access_token: string }>('/auth/jwt/login', {
    method: 'POST',
    body: new URLSearchParams({ username: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  });
  const headers = { Authorization: `Bearer ${access_token}`, 'Content-Type': 'application/json' };
  const models = await api<{ model_id: string; enabled: boolean; legacy: boolean }[]>(
    '/models/?agent_kind=opencode',
    { headers },
  );
  const model = models.find((m) => m.enabled && !m.legacy);
  if (!model) {
    throw new Error('GET /models/?agent_kind=opencode returned no enabled, non-legacy model');
  }
  const workspace = await api<{ id: string }>('/workspaces', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'smoke',
      source_type: 'local',
      workspace_path: REPO_DIR,
      sandbox_provider: 'host',
    }),
  });
  await api('/channels', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      workspace_id: workspace.id,
      name: CHANNEL_NAME,
      members: [{ model_id: model.model_id }],
    }),
  });
  const longChat = await api<{ id: string }>('/chat/chats', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: LONG_CHAT_TITLE,
      model_id: model.model_id,
      workspace_id: workspace.id,
    }),
  });
  execFileSync(
    'python',
    ['-c', INSERT_MESSAGES, longChat.id, model.model_id, String(LONG_CHAT_MESSAGES)],
    { cwd: BACKEND_DIR, env: { ...process.env, ...BACKEND_ENV } },
  );
  await api('/chat/chats', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: CHAT_TITLE,
      model_id: model.model_id,
      workspace_id: workspace.id,
    }),
  });
  return () => rmSync(SMOKE_DIR, { recursive: true, force: true });
}
