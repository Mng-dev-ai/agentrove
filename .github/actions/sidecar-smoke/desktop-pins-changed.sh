#!/usr/bin/env bash
# Usage: desktop-pins-changed.sh [<git diff revisions>]. Run from the repo root; prints true or false.
set -euo pipefail

diff=$(git diff -U0 "$@" -- scripts/acp-providers.env)
if grep -Eq '^[-+](CLAUDE_AGENT_ACP_VERSION|CLAUDE_CODE_VERSION|CODEX_ACP_VERSION)=' <<<"$diff"; then
  echo true
else
  echo false
fi
