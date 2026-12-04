#!/usr/bin/env bash
# Usage: smoke.sh <python>. Boots the backend from a sidecar-layout copy in a venv holding only backend/requirements-core.txt; needs uv on PATH.
set -euo pipefail

READY_TIMEOUT_SECONDS=60

base_python=$1
root=$(cd "$(dirname "$0")/../../.." && pwd)
scratch=$(mktemp -d)
backend_pid=

cleanup() {
  if [ -n "$backend_pid" ]; then
    kill -KILL "$backend_pid" 2>/dev/null || true
    wait "$backend_pid" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT

fail() {
  echo "$1" >&2
  cat "$scratch/backend.log" >&2
  exit 1
}

uv venv --quiet --python "$base_python" "$scratch/venv"
python="$scratch/venv/bin/python"
uv pip install --quiet --python "$python" -r "$root/backend/requirements-core.txt" -c "$root/backend/requirements.lock"

"$python" -c '
import importlib.util, sys
present = [m for m in ("redis", "sqladmin", "wtforms", "prometheus_fastapi_instrumentator") if importlib.util.find_spec(m)]
sys.exit(f"Server-only packages installed by the core set: {present}" if present else 0)
'

sidecar="$scratch/sidecar"
mkdir "$sidecar"
cp -R "$root/backend/app" "$root/backend/migrations" "$root/backend/alembic.ini" "$root/backend/migrate.py" "$root/desktop/entry.py" "$root/mcp-server" "$sidecar/"
find "$sidecar" -name __pycache__ -prune -exec rm -rf {} +
rm -rf "$sidecar/mcp-server/.venv"

export HOME="$scratch/home"
mkdir "$HOME"
port=$("$python" -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
(
  cd "$sidecar"
  DESKTOP_MODE=true \
    SECRET_KEY=$("$python" -c 'import secrets; print(secrets.token_hex(32))') \
    BASE_URL="http://127.0.0.1:$port" \
    DATABASE_URL="sqlite+aiosqlite:///$scratch/agentrove.db" \
    STORAGE_PATH="$scratch/storage" \
    exec "$python" -B entry.py
) >"$scratch/backend.log" 2>&1 &
backend_pid=$!

for ((elapsed = 0; elapsed < READY_TIMEOUT_SECONDS; elapsed++)); do
  if curl -fs -o /dev/null --max-time 1 "http://127.0.0.1:$port/api/v1/readyz"; then
    echo "Backend ready after ${elapsed}s"
    exit 0
  fi
  if ! kill -0 "$backend_pid" 2>/dev/null; then
    fail "Backend exited before /api/v1/readyz answered"
  fi
  sleep 1
done
fail "Backend did not answer /api/v1/readyz within ${READY_TIMEOUT_SECONDS}s"
