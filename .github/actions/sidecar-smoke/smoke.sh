#!/usr/bin/env bash
# Usage: smoke.sh <sidecar-dir>. Writes only to a temp dir, so it can run against the sidecar inside a built .app.
set -euo pipefail

READY_TIMEOUT_SECONDS=60

sidecar=$1
here=$(cd "$(dirname "$0")" && pwd)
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

export HOME="$scratch/home"
mkdir "$HOME"
python=("$sidecar/python/bin/python3" -B)
node="$sidecar/node/bin/node"

"${python[@]}" -c 'import ssl, pydantic_core, uvloop, watchfiles, sqlalchemy'
"$node" -e 'if (new Function("return 42")() !== 42) process.exit(1)'
"$sidecar/node/bin/npm" --version
"$sidecar/node/bin/npx" --version
"$sidecar/bin/rg" --version
"$sidecar/bin/claude" --version
test "$(find "$sidecar" -type f -name 'claude*' -size +100M | wc -l)" -eq 1
for launcher in claude-agent-acp codex-acp; do
  "$node" "$here/acp-initialize.mjs" "$sidecar/bin/$launcher"
done

port=$("${python[@]}" -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')
SECRET_KEY=$("${python[@]}" -c 'import secrets; print(secrets.token_hex(32))') \
  BASE_URL="http://127.0.0.1:$port" \
  DATABASE_URL="sqlite+aiosqlite:///$scratch/agentrove.db" \
  STORAGE_PATH="$scratch/storage" \
  "$sidecar/agentrove-backend" &
backend_pid=$!

for ((elapsed = 0; elapsed < READY_TIMEOUT_SECONDS; elapsed++)); do
  if curl -fs -o /dev/null --max-time 1 "http://127.0.0.1:$port/api/v1/readyz"; then
    echo "Backend ready after ${elapsed}s"
    exit 0
  fi
  if ! kill -0 "$backend_pid" 2>/dev/null; then
    echo "Backend exited before /api/v1/readyz answered" >&2
    exit 1
  fi
  sleep 1
done
echo "Backend did not answer /api/v1/readyz within ${READY_TIMEOUT_SECONDS}s" >&2
exit 1
