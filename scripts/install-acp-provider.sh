#!/usr/bin/env bash
# Installs one ACP provider CLI at its scripts/acp-providers.env pin. Image paths,
# aliases and owners stay in the Dockerfiles.
set -euo pipefail

. /opt/acp-providers.env

usage() {
  echo "usage: $0 npm|opencode, or $0 grok|antigravity <dest>" >&2
  exit 1
}

arch_name() {
  case "$(uname -m)" in
    x86_64|amd64) echo "$1" ;;
    aarch64|arm64) echo "$2" ;;
    *) echo "unsupported arch: $(uname -m)" >&2; exit 1 ;;
  esac
}

provider=${1:-}
dest=${2:-}

case "$provider" in
  npm)
    npm install -g \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION:?}" \
      "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION:?}" \
      "@agentclientprotocol/codex-acp@${CODEX_ACP_VERSION:?}" \
      "@openai/codex@${CODEX_VERSION:?}" \
      "@github/copilot@${COPILOT_VERSION:?}"
    ;;
  opencode)
    curl -fsSL https://opencode.ai/v2/install | bash -s -- --version "${OPENCODE_VERSION:?}"
    ;;
  grok)
    [ -n "$dest" ] || usage
    arch=$(arch_name x86_64 aarch64)
    mkdir -p "$(dirname "$dest")"
    # Not install.sh: it installs to ~/.grok/bin and symlinks into /usr/local/bin.
    curl -fsSL "https://x.ai/cli/grok-${GROK_VERSION:?}-linux-${arch}" -o "$dest"
    chmod +x "$dest"
    ;;
  antigravity)
    [ -n "$dest" ] || usage
    arch=$(arch_name x86_64 arm64)
    mkdir -p /opt/antigravity "$(dirname "$dest")"
    curl -fsSL "https://dl.google.com/agy-extensions/releases/linux/agy-acp-server-${ANTIGRAVITY_VERSION:?}-linux-${arch}.zip" \
      -o /tmp/antigravity.zip
    unzip /tmp/antigravity.zip -d /opt/antigravity
    rm /tmp/antigravity.zip
    chmod +x /opt/antigravity/agy_acp_server.par /opt/antigravity/localharness_external
    printf '#!/bin/sh\nexec /opt/antigravity/agy_acp_server.par --uid= "$@"\n' > "$dest"
    chmod +x "$dest"
    ;;
  *)
    usage
    ;;
esac
