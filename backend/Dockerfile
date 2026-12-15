FROM python:3.12-slim

# Create a non-root user because claude-code causes permission issues when using bypassPermissions mode
# see https://github.com/anthropics/claude-code-sdk-python/issues/30
RUN groupadd -r appuser && useradd -r -g appuser -m -d /home/appuser appuser

WORKDIR /app

COPY scripts/node.env /opt/node.env
RUN . /opt/node.env && \
    apt-get update && \
    apt-get install -y --no-install-recommends curl ca-certificates gnupg && \
    # gh isn't in Debian's repos — add GitHub's apt source (needs curl, just installed)
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    -o /usr/share/keyrings/githubcli-archive-keyring.gpg && \
    echo "deb [signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends gcc libpq-dev git git-crypt \
    gosu docker-cli \
    build-essential \
    openssh-client \
    gh ripgrep fd-find jq less tree unzip tmux \
    file vim nano wget procps psmisc lsof rsync patch \
    iproute2 netcat-openbsd dnsutils && \
    ln -s "$(command -v fdfind)" /usr/local/bin/fd && \
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && \
    apt-get install -y nodejs="${NODE_VERSION:?}-1nodesource1" && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

RUN . /etc/os-release && \
    curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.noarmor.gpg" \
    -o /usr/share/keyrings/tailscale-archive-keyring.gpg && \
    curl -fsSL "https://pkgs.tailscale.com/stable/debian/${VERSION_CODENAME}.tailscale-keyring.list" \
    -o /etc/apt/sources.list.d/tailscale.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends tailscale && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Playwright + Chromium for browser-testing local dev servers.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV NODE_PATH=/usr/lib/node_modules
COPY scripts/playwright.env /opt/playwright.env
RUN . /opt/playwright.env && \
    npm install -g "playwright@${PLAYWRIGHT_VERSION:?}" && \
    playwright install --with-deps chromium && \
    chmod -R a+rX /ms-playwright && \
    apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# ACP provider CLIs: the installer reads every pin from the manifest and fails
# the build on a missing or empty one.
COPY scripts/acp-providers.env /opt/acp-providers.env
COPY scripts/codex-audio.mjs /opt/codex-audio.mjs
COPY scripts/install-acp-provider.sh /opt/install-acp-provider.sh

RUN /opt/install-acp-provider.sh npm

# OpenCode CLI — used for the OpenCode ACP server (`opencode acp`); installs to
# /root/.opencode/bin.
RUN /opt/install-acp-provider.sh opencode && \
    cp /root/.opencode/bin/opencode /usr/local/bin/opencode && \
    chmod +x /usr/local/bin/opencode

# Grok Build CLI — used for the Grok ACP server (`grok agent stdio`).
RUN /opt/install-acp-provider.sh grok /usr/local/bin/grok

RUN /opt/install-acp-provider.sh antigravity /usr/local/bin/antigravity

# Install uv package manager
RUN curl -LsSf https://astral.sh/uv/install.sh | bash

COPY backend/requirements.lock .

RUN /root/.local/bin/uv pip install --system --no-cache -r requirements.lock

COPY backend/ /app/

# Agentrove chat MCP server (mcp-server/server.py) lives at the repo root, not
# under backend/. The backend spawns it from /app/mcp-server/ (see MCP_SERVER_PATH
# in services/agent.py), so it must ship in the image — the desktop sidecar bundles
# it separately via run_build.mjs, but the cloud/VPS image needs it copied here.
COPY mcp-server/ /app/mcp-server/

RUN chown -R appuser:appuser /app && \
    chmod -R 755 /app && \
    chmod +x /app/entrypoint.sh

ENV HOME=/home/appuser
ENV PYTHONUNBUFFERED=1
ENV TERM=xterm-256color

RUN mkdir -p /data/agentrove/storage/images /data/agentrove/storage/pdfs /data/agentrove/storage/xlsx && \
    chown -R appuser:appuser /data/agentrove/storage

EXPOSE 8080

ENTRYPOINT ["/app/entrypoint.sh"]
CMD []
