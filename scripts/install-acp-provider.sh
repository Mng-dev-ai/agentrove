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
    node /opt/codex-audio.mjs "$(npm root -g)/@agentclientprotocol/codex-acp/dist/index.js"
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
    # The archive path is <version>-<build>/<dir>/<file>; arm64 lives under linux-arm.
    asset=$(arch_name linux-x64/cli_linux_x64 linux-arm/cli_linux_arm64)
    mkdir -p "$(dirname "$dest")"
    curl -fsSL "https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_VERSION:?}/${asset}.tar.gz" \
      | tar -xzO antigravity > "$dest"
    chmod +x "$dest"
    ;;
  *)
    usage
    ;;
esac
