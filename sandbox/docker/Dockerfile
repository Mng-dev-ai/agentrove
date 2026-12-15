FROM ubuntu:22.04

ENV DEBIAN_FRONTEND=noninteractive
ENV HOME=/home/user
ENV PATH="/home/user/.local/bin:/home/user/.nvm/current/bin:$PATH"
ENV NVM_DIR="/home/user/.nvm"
ENV TERM=xterm-256color

RUN apt-get update && apt-get install -y \
    curl \
    git \
    git-crypt \
    unzip \
    zip \
    build-essential \
    software-properties-common \
    sudo \
    openssh-client \
    jq \
    tmux \
    ripgrep \
    ca-certificates \
    gnupg \
    file \
    vim \
    nano \
    wget \
    less \
    tree \
    fd-find \
    procps \
    psmisc \
    lsof \
    rsync \
    patch \
    iproute2 \
    netcat-openbsd \
    dnsutils \
    && ln -sf "$(command -v fdfind)" /usr/local/bin/fd \
    && add-apt-repository -y ppa:deadsnakes/ppa \
    && apt-get update \
    && apt-get install -y python3.12 python3.12-venv python3.12-dev \
    && update-alternatives --install /usr/bin/python3 python3 /usr/bin/python3.12 1 \
    && update-alternatives --install /usr/bin/python python /usr/bin/python3.12 1 \
    && curl -sS https://bootstrap.pypa.io/get-pip.py | python3.12 \
    && rm -rf /var/lib/apt/lists/*

RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg && \
    chmod go+r /usr/share/keyrings/githubcli-archive-keyring.gpg && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | tee /etc/apt/sources.list.d/github-cli.list > /dev/null && \
    apt-get update && \
    apt-get install -y gh && \
    rm -rf /var/lib/apt/lists/*

# Apt install, not get.docker.com: that script now pulls docker-model-plugin,
# whose postinst fails under qemu arm64. policy-rc.d blocks docker.service start.
RUN install -m 0755 -d /etc/apt/keyrings && \
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc && \
    chmod a+r /etc/apt/keyrings/docker.asc && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "${VERSION_CODENAME}") stable" > /etc/apt/sources.list.d/docker.list && \
    printf '#!/bin/sh\nexit 101\n' > /usr/sbin/policy-rc.d && \
    chmod +x /usr/sbin/policy-rc.d && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
        docker-ce \
        docker-ce-cli \
        containerd.io \
        docker-buildx-plugin \
        docker-compose-plugin && \
    mkdir -p /etc/docker && \
    echo '{"storage-driver": "vfs"}' > /etc/docker/daemon.json && \
    rm -rf /var/lib/apt/lists/*

RUN useradd -m -s /bin/bash -u 1000 user && \
    echo "user ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/user && \
    chmod 0440 /etc/sudoers.d/user && \
    usermod -aG docker user && \
    chown -R user:user /home/user

COPY --chmod=755 sandbox/docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY scripts/node.env /opt/node.env

USER user
WORKDIR /home/user

RUN curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash && \
    . "$NVM_DIR/nvm.sh" && \
    . /opt/node.env && \
    nvm install "${NODE_VERSION:?}" && \
    nvm use "$NODE_VERSION" && \
    nvm alias default "$NODE_VERSION" && \
    ln -s "$NVM_DIR/versions/node/v$NODE_VERSION" "$NVM_DIR/current"

# Workspace browser runtime, above the ACP manifest so its daily bumps don't rebuild it.
USER root
COPY scripts/playwright.env /opt/playwright.env
RUN export HOME=/root && \
    . /opt/playwright.env && \
    npm install --prefix /opt/agentrove-browser --no-audit --no-fund \
        "playwright-core@${PLAYWRIGHT_VERSION:?}" && \
    PLAYWRIGHT_BROWSERS_PATH=/opt/agentrove-browser/ms-playwright \
        node /opt/agentrove-browser/node_modules/playwright-core/cli.js \
        install --with-deps chromium --no-shell && \
    chmod -R a+rX /opt/agentrove-browser && \
    rm -rf /root/.npm /var/lib/apt/lists/*

# ACP provider CLIs: the installer reads every pin from the manifest and fails
# the build on a missing or empty one.
COPY scripts/acp-providers.env /opt/acp-providers.env
COPY scripts/codex-audio.mjs /opt/codex-audio.mjs
COPY scripts/install-acp-provider.sh /opt/install-acp-provider.sh

RUN /opt/install-acp-provider.sh antigravity /home/user/.local/bin/antigravity && \
    chown -R user:user /home/user/.local

EXPOSE 3000 3001 5000 8000 8080 5173 4200 8888 4321 3030 5500 1234 4000

USER user

RUN . "$NVM_DIR/nvm.sh" && \
    /opt/install-acp-provider.sh npm

# OpenCode CLI (installs `opencode` to ~/.opencode/bin; symlink into ~/.local/bin
# so the ACP binary resolves without modifying PATH).
RUN /opt/install-acp-provider.sh opencode && \
    mkdir -p /home/user/.local/bin && \
    ln -sf /home/user/.opencode/bin/opencode /home/user/.local/bin/opencode

# Grok Build CLI — static binary in ~/.local/bin (already on PATH).
RUN /opt/install-acp-provider.sh grok /home/user/.local/bin/grok

RUN python3 -m pip install --user --upgrade pip && \
    python3 -m pip install --user \
    uv

COPY --chown=user:user --chmod=755 backend/app/services/sandbox_providers/git-askpass.sh /home/user/.git-askpass.sh

RUN echo 'export NVM_DIR="$HOME/.nvm"' >> ~/.bashrc && \
    echo '[ -s "$NVM_DIR/nvm.sh" ] && \. "$NVM_DIR/nvm.sh"' >> ~/.bashrc && \
    echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc

RUN mkdir -p /home/user/.claude && \
    mkdir -p /home/user/.checkpoints

ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["/bin/bash"]
