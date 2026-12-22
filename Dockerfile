# The factory with its agent CLIs, for Docker Compose on any machine (amd64 or arm64).
FROM node:24-bookworm-slim

# The git author when an agent commits: a container has no user name or hostname for git to guess one from.
# Override with the same four variables in .env.
ENV NEXT_TELEMETRY_DISABLED=1 \
    FACTORY_DATA_DIR=/data \
    FACTORY_HOST=0.0.0.0 \
    GIT_AUTHOR_NAME="software-factory orchestrator" \
    GIT_COMMITTER_NAME="software-factory orchestrator" \
    GIT_AUTHOR_EMAIL=factory@users.noreply.github.com \
    GIT_COMMITTER_EMAIL=factory@users.noreply.github.com \
    PORT=3000

RUN apt-get update \
 && apt-get install -y --no-install-recommends git openssh-client ca-certificates curl gh sudo python3 make jq ripgrep \
 && rm -rf /var/lib/apt/lists/*

# Agents run as users of their own, which cannot open the factory's database or keys (/data). The factory's user may
# become one of them, and nothing else; the environment it gives is passed on as it is. `agent` keeps the sign-ins made
# in Settings. Each job that runs at once has a user too (agent1 to agent32), so jobs cannot reach each other.
RUN useradd --create-home --uid 1001 --shell /bin/sh agent \
 && groupadd --gid 1100 agents \
 && for n in $(seq 1 32); do \
      groupadd --gid $((1100 + n)) agent$n \
   && useradd --uid $((1100 + n)) --gid agent$n --groups agents --no-create-home --home-dir /nonexistent \
        --shell /bin/sh agent$n || exit 1; \
    done \
 && usermod --append --groups "agent,$(seq -s, -f 'agent%g' 1 32)" node \
 && printf '%s\n' \
      'Defaults:node !env_reset, !secure_path, !set_home, !always_set_home, !requiretty, !use_pty' \
      'node ALL=(agent) NOPASSWD: ALL' \
      'node ALL=(%agents) NOPASSWD: ALL' > /etc/sudoers.d/factory \
 && chmod 440 /etc/sudoers.d/factory \
 && visudo -c -q \
 && mkdir -p /etc/factory \
 && printf '[safe]\n\tdirectory = *\n' > /etc/factory/agent-gitconfig \
 && mkdir -p /agent/work /agent/shared /agent/slots \
 && chown agent:agent /agent/work \
 && chown node:node /agent/shared

# The agents the factory can run, pinned so a build is repeatable and a new release cannot break it. To update one,
# change its version here (or pass --build-arg) and run scripts/deploy.sh. On GitHub, update-agents.yml raises them every
# night. Each is started once here, so a release that does not run on this machine fails the build, not the jobs.
ARG CLAUDE_CODE_VERSION=2.1.355
ARG CODEX_VERSION=0.177.1
ARG COPILOT_VERSION=1.0.125
RUN npm install -g --no-audit --no-fund \
    @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} @openai/codex@${CODEX_VERSION} @github/copilot@${COPILOT_VERSION} \
 && HOME=/tmp/agent-check claude --version && HOME=/tmp/agent-check codex --version && rm -rf /tmp/agent-check

# Copilot unpacks about 330 MB into the home of whoever runs it, so that is done once here and every run uses the
# result. Some arm64 kernels also refuse to run its binary directly (github/copilot-cli#2060), so there the system
# loader starts it.
RUN run="$(readlink -f /usr/local/bin/copilot)" \
 && if [ "$(uname -m)" = "aarch64" ]; then \
      run="/lib/ld-linux-aarch64.so.1 /usr/local/lib/node_modules/@github/copilot/node_modules/@github/copilot-linux-arm64/copilot"; \
    fi \
 && rm /usr/local/bin/copilot \
 && printf '#!/bin/sh\nexport COPILOT_AUTO_UPDATE=false\nif [ -d /opt/copilot/dist ]; then export COPILOT_CLI_DIST_DIR=/opt/copilot/dist; fi\nexec %s "$@"\n' \
      "$run" > /usr/local/bin/copilot \
 && chmod +x /usr/local/bin/copilot \
 && COPILOT_CACHE_HOME=/opt/copilot HOME=/tmp/copilot-unpack copilot --version > /dev/null \
 && for dist in /opt/copilot/pkg/*/*; do if [ -d "$dist" ]; then ln -s "$dist" /opt/copilot/dist; fi; done \
 && mkdir -p /opt/copilot && chmod -R a+rX,go-w /opt/copilot \
 && rm -rf /tmp/copilot-unpack

# Flutter, for jobs on Flutter projects. Pinned like the agents; set the version empty to leave it out (about 1.5 GB).
# Its cache is writable by the agents' sandbox, which otherwise cannot download tools while running a test.
ARG FLUTTER_VERSION=3.50.3
# Last on the PATH: agents own this folder, so nothing in it may stand in for a program the factory runs.
ENV PATH=$PATH:/opt/flutter/bin \
    FACTORY_AGENT_WRITABLE_DIRS=/opt/flutter/bin/cache
RUN if [ -n "$FLUTTER_VERSION" ]; then \
      apt-get update \
   && apt-get install -y --no-install-recommends unzip xz-utils zip libglu1-mesa \
   && rm -rf /var/lib/apt/lists/* \
   && git clone --depth 1 --branch "$FLUTTER_VERSION" https://github.com/flutter/flutter.git /opt/flutter \
   && chown -R agent:agent /opt/flutter \
   && runuser -u agent -- env HOME=/home/agent PATH="$PATH" flutter config --no-analytics \
   && runuser -u agent -- env HOME=/home/agent PATH="$PATH" flutter precache --universal \
   && chmod -R a+rX /opt/flutter \
   && chown -R root:root /opt/flutter; \
    fi

# A browser, so agents can screenshot what they change: `factory-screenshot <url, folder or page.html> <file.png>`.
ARG PLAYWRIGHT_VERSION=1.66.0
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers
RUN npm install -g --no-audit --no-fund playwright@${PLAYWRIGHT_VERSION} \
 && playwright install --with-deps chromium \
 && apt-get update \
 && apt-get install -y --no-install-recommends fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*
COPY scripts/screenshot.mjs /usr/local/lib/factory-screenshot.mjs
# The wrapper names the browsers' folder itself: agents do not inherit this image's environment.
RUN printf '#!/bin/sh\nPLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers exec node /usr/local/lib/factory-screenshot.mjs "$@"\n' > /usr/local/bin/factory-screenshot \
 && chmod +x /usr/local/bin/factory-screenshot

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --ignore-scripts
COPY . .
RUN npm run build \
 && mkdir -p /data \
 && chown -R node:node /data /app/.next \
 && chmod 700 /data /home/node

ENV FACTORY_AGENT_USER=agent \
    FACTORY_AGENT_DIR=/agent/work \
    FACTORY_AGENT_SLOTS_DIR=/agent/slots \
    FACTORY_SHARED_DIR=/agent/shared \
    FACTORY_AGENT_GITCONFIG=/etc/factory/agent-gitconfig

USER node
EXPOSE 3000
# Sign-in is required as soon as a public origin is set; without one the factory is open on this machine only.
CMD ["sh", "-c", "exec node scripts/local.mjs ${FACTORY_PUBLIC_ORIGIN:+--sign-in}"]
# The commit this image was built from, shown by GET /api/v1/info. scripts/deploy.sh passes it. Last, so a new commit
# rebuilds only this layer.
ARG FACTORY_COMMIT=unknown
ENV FACTORY_COMMIT=${FACTORY_COMMIT}
