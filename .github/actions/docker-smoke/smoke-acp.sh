#!/usr/bin/env bash
set -euo pipefail

here=$(dirname "$0")
while read -r -a argv; do
  node "$here/../sidecar-smoke/acp-initialize.mjs" "${argv[@]}" </dev/null
done <"$here/acp-launchers.txt"
